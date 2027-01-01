import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { admin, clear, rows } from './backend-fixture';
const visited = vi.hoisted(() => [] as string[]);
vi.mock('@/integrations/supabase/client.server', () => ({ supabaseAdmin: admin }));
vi.mock('@/lib/appdeploy-client', async () => {
  const { handler } = await import('@/server/backend/index');
  const call = async (method: string, url: string, body?: any) => {
    visited.push(method + ' ' + url);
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
  cleanup(); clear(); visited.length = 0;
  // Creates fixture records through the real existing API, never hosted data.
  await handler(new Request('http://localhost:8080/api/platform/tenants', { method: 'POST', headers: { authorization: 'Bearer test-session', origin: 'http://localhost:8080', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Regression organisation' }) }));
});
describe('Existing UI and API integration with isolated SDK fixtures', () => {
  const modules = ['Admissions', 'Students', 'Academic Setup', 'Guardians & Parents', 'Staff & HR', 'Attendance', 'Lessons & Assignments', 'Timetable', 'Examinations', 'Results & Reports', 'Library', 'Transport', 'Hostel & Dormitory', 'Inventory', 'Communication', 'Fees & Billing', 'Accounting', 'Payroll', 'Analytics & Reports', 'System Configuration', 'Platform Governance', 'Architecture & Roadmap', 'Engineering Architecture', 'Role & Permission Management'];
  it.each(modules)('opens %s and returns to the dashboard', async name => {
    render(<App />);
    const nav = await screen.findByRole('navigation');
    const button = screen.getByRole('button', { name });
    await waitFor(() => expect(visited.some(path => path.startsWith('GET /api/dashboard/overview'))).toBe(true));
    const dashboardReads = visited.filter(path => path.startsWith('GET /api/dashboard/overview')).length;
    fireEvent.click(button);
    const endpoints: Record<string, string> = {
      Admissions: '/api/admissions', Students: '/api/students', 'Academic Setup': '/api/platform/schools',
      'Guardians & Parents': '/api/students', 'Staff & HR': '/api/platform/schools', Attendance: '/api/platform/schools',
      'Lessons & Assignments': '/api/platform/schools', Timetable: '/api/platform/schools', Examinations: '/api/platform/schools',
      'Results & Reports': '/api/platform/schools', 'System Configuration': '/api/platform/configuration',
      'Platform Governance': '/api/platform/organisation-nodes', 'Role & Permission Management': '/api/platform/roles',
    };
    const endpoint = endpoints[name];
    if (endpoint) await waitFor(() => expect(visited.some(path => path.startsWith('GET ' + endpoint))).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    await waitFor(() => expect(visited.filter(path => path.startsWith('GET /api/dashboard/overview')).length).toBeGreaterThan(dashboardReads));
    expect(nav).toBeInTheDocument();
    await screen.findByText('Regression organisation', { selector: 'b' });
  });
  it('creates and archives a school through governance without replacing tenant records', async () => {
    render(<App />);
    await screen.findByRole('navigation');
    fireEvent.click(screen.getByRole('button', { name: 'Platform Governance' }));
    const tenant = rows('tenants')[0].id;
    const add = await screen.findByRole('button', { name: 'Add node' });
    const form = add.closest('form');
    if (!form) throw new Error('Organisation form was not found');
    fireEvent.change(within(form).getAllByRole('combobox')[0] as HTMLElement, { target: { value: 'school' } });
    fireEvent.change(within(form).getAllByRole('combobox')[1] as HTMLElement, { target: { value: '__new' } });
    fireEvent.change(screen.getByPlaceholderText('New school name'), { target: { value: 'Regression school' } });
    fireEvent.click(add);
    await screen.findByText('Regression school', { selector: 'b' });
    const school = rows('schools_' + tenant)[0];
    expect(school.schoolId).toBe(school.id);
    expect(rows('organisation_nodes_' + tenant).find(x => x.schoolId === school.id).id).toBe('school_' + school.id);
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(rows('organisation_nodes_' + tenant).find(x => x.schoolId === school.id).status).toBe('archived'));
    fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }));
    await waitFor(() => expect(screen.queryByText('Regression school', { selector: 'b' })).toBeNull());
    expect(rows('schools_' + tenant)[0].status).toBe('active');
    expect(rows('tenants')[0].id).toBe(tenant);
  });
});