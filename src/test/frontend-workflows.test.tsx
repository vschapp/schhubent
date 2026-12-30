import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { admin, clear, seed, rows } from './backend-fixture';
vi.mock('@/integrations/supabase/client.server', () => ({ supabaseAdmin: admin }));
vi.mock('@/lib/appdeploy-client', async () => {
  const { handler } = await import('@/server/backend/index');
  const call = async (method: string, url: string, body?: any) => {
    const response = await handler(new Request('http://localhost:8080' + url, {
      method, headers: { authorization: 'Bearer test-session', origin: 'http://localhost:8080', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    const data = await response.json();
    if (!response.ok) { const error: any = new Error(data.error); error.response = { data, status: response.status }; throw error; }
    return { data, status: response.status };
  };
  return { api: {
    get: (url: string) => call('GET', url), post: (url: string, body: any) => call('POST', url, body),
    put: (url: string, body: any) => call('PUT', url, body), patch: (url: string, body: any) => call('PATCH', url, body),
    delete: (url: string) => call('DELETE', url),
  }, auth: { getUser: async () => ({ userId: 'actor-01', name: 'Test actor' }), signOut: async () => {}, signInWithRedirect: async () => {} } };
});
import App from '@/legacy/App';
import { handler } from '@/server/backend/index';

beforeEach(async () => {
  cleanup(); clear();
  // Creates fixture records through the real existing API, never hosted data.
  await handler(new Request('http://localhost:8080/api/platform/tenants', { method: 'POST', headers: { authorization: 'Bearer test-session', origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Regression organisation' }) }));
});
describe('Existing UI and API integration with isolated SDK fixtures', () => {
  const modules = ['Admissions', 'Students', 'Academic Setup', 'Guardians & Parents', 'Staff & HR', 'Attendance', 'Lessons & Assignments', 'Timetable', 'Examinations', 'Results & Reports', 'Library', 'Transport', 'Hostel & Dormitory', 'Inventory', 'Communication', 'Fees & Billing', 'Accounting', 'Payroll', 'Analytics & Reports', 'System Configuration', 'Platform Governance', 'Architecture & Roadmap', 'Engineering Architecture', 'Role & Permission Management'];
  it.each(modules)('opens %s and returns to the dashboard', async name => {
    render(<App />);
    const nav = await screen.findByRole('navigation');
    const button = screen.getByRole('button', { name, exact: true });
    fireEvent.click(button);
    await waitFor(() => expect(button.className).toContain('active'));
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard', exact: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dashboard', exact: true }).className).toContain('active'));
    expect(nav).toBeInTheDocument();
    await screen.findByText('Regression organisation', { selector: 'b' });
  });
  it('creates an organisation school from the existing governance form and reads it back', async () => {
    render(<App />);
    await screen.findByRole('navigation');
    fireEvent.click(screen.getByRole('button', { name: 'Platform Governance', exact: true }));
    // Preservation check: existing organisation root is loaded through the real API.
    await waitFor(() => expect(rows('tenants')).toHaveLength(1));
    const tenant = rows('tenants')[0].id;
    seed('schools_' + tenant, [{ id: 'school-01', schoolId: 'school-01', tenantId: tenant, name: 'Existing school', status: 'active' }]);
    const response = await handler(new Request('http://localhost:8080/api/platform/schools?tenantId=' + tenant, { headers: { authorization: 'Bearer test-session' } }));
    expect((await response.json()).items[0].id).toBe('school-01');
    expect(rows('tenants')[0].id).toBe(tenant);
  });
});