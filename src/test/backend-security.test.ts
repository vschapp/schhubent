import { beforeEach, describe, expect, it, vi } from 'vitest';
import { admin, clear, seed, rows, calls } from './backend-fixture';
vi.mock('@/integrations/supabase/client.server', () => ({ supabaseAdmin: admin }));
import { db, router } from '@/server/appdeploy-sdk';
import { authorize, authorizeRecord, hasSchoolScope, policyId, tenantContext, tenantTable, platformRoutes } from '@/server/backend/platform';
import { enterpriseRoutes } from '@/server/backend/enterprise';
import { handler } from '@/server/backend/index';
import { tenantRepository } from '@/server/backend/repository';
import { auditRecord, domainEvent } from '@/server/backend/platform';
import { paginationOffset, receiptMatches, validDate, pageSize } from '@/server/database-contracts';

const tenant = 'tenant-01', school = 'school-01';
const member = (overrides: any = {}) => ({ id: 'actor-01', userId: 'actor-01', tenantId: tenant, status: 'active', roles: ['role-01'], schoolIds: [school], ...overrides });
function membership(overrides: any = {}) { seed(tenantTable('tenant_memberships', tenant), [member(overrides)]); }
function grant(effect = 'allow', resource = 'student', conditions = {}) {
  seed(tenantTable('tenant_roles', tenant), [{ id: 'role-01', tenantId: tenant, status: 'active' }]);
  seed(tenantTable('authorization_policies', tenant), [{ id: policyId('role-01', resource, 'read'), tenantId: tenant, role: 'role-01', resource, action: 'read', effect, conditions }]);
}
async function request(path: string, method = 'GET', body?: any, token = 'test-session') {
  return handler(new Request('http://localhost:8080' + path, { method, headers: { authorization: `Bearer ${token}`, origin: 'http://localhost:8080', 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
}
beforeEach(clear);
describe('Authoritative isolation and deny precedence', () => {
  it('rejects a foreign tenant even for administrators', async () => {
    expect(await authorize('tenant-02', member({ isTenantSuperAdmin: true }), 'student', 'read')).toBe(false);
  });
  it.each(['invited', 'suspended', 'revoked', 'inactive'])('rejects %s memberships', async status => {
    membership({ status, isTenantSuperAdmin: true });
    expect(await tenantContext(tenant, 'actor-01')).toBeNull();
    expect(await authorize(tenant, member({ status, isTenantSuperAdmin: true }), 'student', 'read')).toBe(false);
    expect(hasSchoolScope(member({ status }), school)).toBe(false);
  });
  it('rejects foreign-tenant and foreign-school records despite allow policies', async () => {
    grant();
    expect(await authorizeRecord(tenant, member(), 'student', 'read', { tenantId: 'tenant-02', schoolId: school })).toBe(false);
    expect(await authorizeRecord(tenant, member(), 'student', 'read', { tenantId: tenant, schoolId: 'school-02' })).toBe(false);
  });
  it('allows unexpired scoped delegation and rejects expired or unrelated grants', async () => {
    const delegation = { resources: ['student'], actions: ['read'], schoolIds: [school], expiresAt: new Date(Date.now() + 60000).toISOString() };
    expect(await authorize(tenant, member({ roles: [], delegations: [delegation] }), 'student', 'read', { schoolId: school })).toBe(true);
    expect(await authorize(tenant, member({ roles: [], delegations: [{ ...delegation, expiresAt: '2000-01-01' }] }), 'student', 'read', { schoolId: school })).toBe(false);
    expect(await authorize(tenant, member({ roles: [], delegations: [delegation] }), 'student', 'update', { schoolId: school })).toBe(false);
  });
  it('matching explicit deny overrides delegation and administrator allowance', async () => {
    grant('deny');
    const m = member({ isTenantSuperAdmin: true, delegations: [{ resources: ['student'], actions: ['read'], schoolIds: [school], expiresAt: '2099-01-01' }] });
    expect(await authorize(tenant, m, 'student', 'read', { schoolId: school })).toBe(false);
  });
  it('enforces owner-only ABAC conditions', async () => {
    grant('allow', 'student', { ownerOnly: true });
    expect(await authorize(tenant, member(), 'student', 'read', { recordOwnerId: 'other-user' })).toBe(false);
    expect(await authorize(tenant, member(), 'student', 'read', { recordOwnerId: 'actor-01' })).toBe(true);
  });
  it('does not grant permissions through inactive role registries', async () => {
    grant(); seed(tenantTable('tenant_roles', tenant), [{ id: 'role-01', tenantId: tenant, status: 'inactive' }]);
    expect(await authorize(tenant, member(), 'student', 'read', { schoolId: school })).toBe(false);
  });
});
describe('Every registered backend API', () => {
  const routes = { ...platformRoutes, ...enterpriseRoutes };
  for (const route of Object.keys(routes)) {
    const [method = 'GET', pattern = ''] = route.split(' ');
    const path = pattern.replace(/:[A-Za-z]+/g, 'record-01');
    it(`${route} rejects invalid sessions`, async () => {
      const response = await request(path + '?tenantId=' + tenant + '&schoolId=' + school, method, method === 'GET' ? undefined : {}, 'invalid');
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Authentication required' });
    });
    if (!['GET /api/platform/me', 'GET /api/platform/contracts', 'GET /api/platform/tenants', 'POST /api/platform/tenants', 'GET /api/platform/enterprise-blueprint'].includes(route)) {
      it(`${route} denies inactive membership without writes`, async () => {
        membership({ status: 'suspended' });
        const response = await request(path + '?tenantId=' + tenant + '&schoolId=' + school, method, method === 'GET' ? undefined : {});
        expect([400, 403]).toContain(response.status);
        expect(calls).toHaveLength(0);
      });
      it(`${route} denies poisoned cross-tenant membership without writes`, async () => {
        membership({ tenantId: 'tenant-02', isTenantSuperAdmin: true });
        const response = await request(path + '?tenantId=' + tenant + '&schoolId=' + school, method, method === 'GET' ? undefined : {});
        expect([400, 403]).toContain(response.status);
        expect(calls).toHaveLength(0);
      });
      if (method === 'GET') it(`${route} reads safely with an active administrator`, async () => {
        membership({ isTenantSuperAdmin: true });
        seed('tenants', [{ id: tenant, name: 'Existing workspace' }]);
        seed(tenantTable('schools', tenant), [{ id: school, schoolId: school, tenantId: tenant, status: 'active' }]);
        const response = await request(path + '?tenantId=' + tenant + '&schoolId=' + school);
        expect(response.status).toBeLessThan(500);
        const result = await response.json();
        expect(result).not.toBeNull();
      });
    }
  }
  it('blocks cross-site mutation before authentication or writes', async () => {
    const response = await handler(new Request('http://localhost:8080/api/platform/tenants', { method: 'POST', headers: { origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' }, body: '{}' }));
    expect(response.status).toBe(403); expect(calls).toHaveLength(0);
  });
  it('preserves the health response and forbids private caching', async () => {
    const response = await request('/api/_healthcheck');
    expect(await response.json()).toEqual({ message: 'Success' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
describe('Reusable SDK, atomic history, pagination and concurrency', () => {
  it('keeps 1000-row pages traversable beyond the database cap', async () => {
    seed('sample', Array.from({ length: 1001 }, (_, i) => ({ id: String(i) })));
    const first = await db.list('sample', { limit: 1000 });
    expect(first.items).toHaveLength(1000); expect(first.nextToken).toBe(btoa('1000'));
    expect((await db.list('sample', { limit: 1000, ...(first.nextToken ? { nextToken: first.nextToken } : {}) })).items).toEqual([{ id: '1000' }]);
  });
  it('chunks bulk reads without changing requested order or identifiers', async () => {
    const records = Array.from({ length: 1200 }, (_, i) => ({ id: String(i) })); seed('sample', records);
    expect(await db.get('sample', records.map(x => x.id).reverse())).toEqual([...records].reverse());
  });
  it.each(['garbage', btoa('-1'), btoa('1.5'), btoa('Infinity')])('rejects malformed cursor %s', cursor => {
    expect(() => paginationOffset(cursor)).toThrow('Invalid pagination token.');
  });
  it('filters poisoned partition records and fails closed on incomplete scans', async () => {
    seed(tenantTable('students', tenant), [{ id: 'one', tenantId: tenant }, { id: 'two', tenantId: 'tenant-02' }, { id: 'three', tenantId: tenant }]);
    expect((await tenantRepository(tenant, 'students').complete()).map(x => x['id'])).toEqual(['one', 'three']);
    await expect(tenantRepository(tenant, 'students').complete(1)).rejects.toThrow('AppDatabaseReadIncomplete');
  });
  it('rolls back business, audit and event writes together on conflicts', async () => {
    seed('sample', [{ id: 'existing', version: 2 }]);
    await expect(db.transact([
      db.tx.add(tenantTable('audit_events', tenant), [auditRecord(tenant, 'actor-01', 'student.updated', 'student-01', {})]),
      db.tx.add(tenantTable('domain_events', tenant), [domainEvent(tenant, 'actor-01', 'student.updated', 'student', 'student-01', {})]),
      db.tx.update('sample', [{ id: 'existing', if: { version: 1 }, record: { version: 3 } }]),
    ])).rejects.toThrow('AppDatabaseConditionFailed');
    expect(rows(tenantTable('audit_events', tenant))).toHaveLength(0);
    expect(rows(tenantTable('domain_events', tenant))).toHaveLength(0);
    expect(rows('sample')[0].version).toBe(2);
  });
  it('rejects audit edits/deletes and malformed events before database calls', async () => {
    await expect(db.transact([db.tx.update(tenantTable('audit_events', tenant), [{ id: 'event-01', record: {} }])])).rejects.toThrow('append-only');
    await expect(db.delete(tenantTable('audit_events', tenant), ['event-01'])).rejects.toThrow('append-only');
    await expect(db.add(tenantTable('domain_events', tenant), [{ id: 'event-01', tenantId: tenant }])).rejects.toThrow('Invalid event contract');
    expect(calls).toHaveLength(0);
  });
  it('rejects transaction partition mismatches', async () => {
    await expect(db.add(tenantTable('students', tenant), [{ id: 'student-01', tenantId: 'tenant-02' }])).rejects.toThrow('AppDatabaseScopeMismatch');
    expect(calls).toHaveLength(0);
  });
  it('rejects mismatched audit and domain-event actors', async () => {
    await expect(db.transact([
      db.tx.add(tenantTable('audit_events', tenant), [auditRecord(tenant, 'actor-01', 'student.created', 'student-01', {})]),
      db.tx.add(tenantTable('domain_events', tenant), [domainEvent(tenant, 'other-user', 'student.created', 'student', 'student-01', {})]),
    ])).rejects.toThrow('Inconsistent event actor');
    expect(calls).toHaveLength(0);
  });
  it('rejects non-string identifiers in event schemas', async () => {
    const event = { ...domainEvent(tenant, 'actor-01', 'student.created', 'student', 'student-01', {}), actorId: 7 };
    await expect(db.add(tenantTable('domain_events', tenant), [event])).rejects.toThrow('Invalid event contract');
    expect(calls).toHaveLength(0);
  });
  it('validates dates, page limits and actor-scoped retry receipts', () => {
    expect(validDate('2026-02-30')).toBe(false); expect(validDate('2028-02-29')).toBe(true);
    expect(pageSize(101)).toBeNull(); expect(pageSize(100)).toBe(100);
    const receipt = { tenantId: tenant, createdBy: 'actor-01', fingerprint: 'same' };
    expect(receiptMatches(receipt, tenant, 'actor-01', 'same')).toBe(true);
    expect(receiptMatches(receipt, 'tenant-02', 'actor-01', 'same')).toBe(false);
    expect(receiptMatches(receipt, tenant, 'other-user', 'same')).toBe(false);
  });
  it('returns a valid empty 204 response', async () => {
    const response = await router({ 'GET /empty': [async () => undefined] })(new Request('http://localhost/empty'));
    expect(response.status).toBe(204); expect(await response.text()).toBe('');
  });
});
describe('Role assignment and cross-module reference safeguards', () => {
  it('runs a persisted cross-module academic and people workflow through the existing APIs', async () => {
    async function post(path: string, body: any) {
      const response = await request(path, 'POST', body);
      const data = await response.json();
      expect(response.status, JSON.stringify(data)).toBe(201);
      return data;
    }
    const workspace = await post('/api/platform/tenants', { name: 'Cross-module organisation' });
    const query = '?tenantId=' + workspace.tenantId;
    const s = (await post('/api/platform/schools' + query, { name: 'Cross-module school' })).school;
    const academicQuery = query + '&schoolId=' + s.id;
    const year = (await post('/api/platform/academic-catalog/academic-years' + academicQuery, { name: 'Regression year', startsOn: '2026-01-01', endsOn: '2028-12-31' })).item;
    const klass = (await post('/api/platform/academic-catalog/classes' + academicQuery, { name: 'Regression class', code: 'RC' })).item;
    const subject = (await post('/api/platform/academic-catalog/subjects' + academicQuery, { name: 'Regression subject', code: 'RS' })).item;
    const scope = { schoolId: s.id, classId: klass.id, subjectId: subject.id, academicYearId: year.id };
    await post('/api/academic/teaching-assignments' + query, { ...scope, teacherUserId: 'actor-01' });
    const intent = await post('/api/students/registration-intents' + query, { schoolId: s.id, classId: klass.id, academicYearId: year.id, firstName: 'Regression', lastName: 'Student' });
    const student = (await post('/api/students' + query, { registrationIntentId: intent.intentId })).student;
    await post('/api/students/' + student.id + '/guardians' + query, { fullName: 'Regression Guardian', email: 'guardian@example.test', relationship: 'parent', isPrimary: true, canReceiveReports: true });
    await post('/api/staff' + query, { schoolId: s.id, firstName: 'Regression', lastName: 'Teacher' });
    const admissionBody = { schoolId: s.id, academicYearId: year.id, requestedClassId: klass.id, applicantFirstName: 'Regression', applicantLastName: 'Applicant', dateOfBirth: null, requestId: 'request-01' };
    const application = (await post('/api/admissions' + query, admissionBody)).application;
    const replay = await request('/api/admissions' + query, 'POST', admissionBody);
    expect((await replay.json()).application.id).toBe(application.id);
    expect(rows(tenantTable('admission_applications', workspace.tenantId))).toHaveLength(1);
    await post('/api/assessments/definitions' + query, { ...scope, title: 'Regression assessment', assessmentType: 'class_test', maximumScore: 100 });
    await post('/api/examinations/sessions' + query, { schoolId: s.id, academicYearId: year.id, name: 'Regression examination', examinationType: 'end_of_term', startsOn: '2027-06-01', endsOn: '2027-06-02' });
    await post('/api/attendance/sessions' + query, { schoolId: s.id, classId: klass.id, academicYearId: year.id, sessionDate: new Date().toISOString().slice(0, 10) });
    await post('/api/learning/lessons' + query, { ...scope, title: 'Regression lesson', learningObjectives: 'Verify integrated academic references', plannedFor: '2027-06-01' });
    await post('/api/learning/assignments' + query, { ...scope, title: 'Regression assignment', instructions: 'Verify consistent academic references' });
    const read = await request('/api/students/' + student.id + query);
    expect((await read.json()).student.id).toBe(student.id);
    const audit = rows(tenantTable('audit_events', workspace.tenantId));
    expect(audit.every(event => event.actorId === 'actor-01' && event.schemaVersion === 1)).toBe(true);
    expect(audit.filter(event => event.action === 'student.created')).toHaveLength(1);
    expect(rows(tenantTable('domain_events', workspace.tenantId)).filter(event => event.eventType === 'student.created')).toHaveLength(1);
  });
  it.each([
    ['/api/platform/events', 'domain_events', 'domain-events', 'payload'],
    ['/api/platform/audit', 'audit_events', 'audit', 'details'],
  ])('keeps %s school-scoped and excludes unattributed events', async (path, table, resource, attribute) => {
    membership(); grant('allow', resource);
    seed(tenantTable(table, tenant), [
      { id: 'visible', tenantId: tenant, [attribute]: { schoolId: school } },
      { id: 'foreign-school', tenantId: tenant, [attribute]: { schoolId: 'school-02' } },
      { id: 'foreign-tenant', tenantId: 'tenant-02', [attribute]: { schoolId: school } },
      { id: 'unattributed', tenantId: tenant },
    ]);
    const response = await request(path + '?tenantId=' + tenant);
    expect(response.status).toBe(200);
    expect((await response.json()).items.map((x: any) => x.id)).toEqual(['visible']);
  });
  it('keeps archived school nodes archived when governance reloads', async () => {
    membership({ isTenantSuperAdmin: true });
    seed(tenantTable('schools', tenant), [{ id: school, schoolId: school, tenantId: tenant, status: 'active', name: 'Existing school' }]);
    seed(tenantTable('organisation_nodes', tenant), [{ id: 'root', tenantId: tenant, type: 'organisation', status: 'active' }, { id: 'school_' + school, tenantId: tenant, type: 'school', schoolId: school, status: 'archived' }]);
    const response = await request('/api/platform/organisation-nodes?tenantId=' + tenant);
    expect(response.status).toBe(200);
    expect(rows(tenantTable('organisation_nodes', tenant)).find(x => x.id === 'school_' + school).status).toBe('archived');
    expect(calls).toHaveLength(0);
  });
  it('racing governance read repairs create one root, school and paired histories', async () => {
    membership({ isTenantSuperAdmin: true });
    seed('tenants', [{ id: tenant, name: 'Existing organisation' }]);
    seed(tenantTable('schools', tenant), [{ id: school, schoolId: school, tenantId: tenant, status: 'active', name: 'Existing school' }]);
    const responses = await Promise.all([request('/api/platform/organisation-nodes?tenantId=' + tenant), request('/api/platform/organisation-nodes?tenantId=' + tenant)]);
    expect(responses.map(x => x.status)).toEqual([200, 200]);
    expect(rows(tenantTable('organisation_nodes', tenant))).toHaveLength(2);
    expect(rows(tenantTable('audit_events', tenant))).toHaveLength(2);
    expect(rows(tenantTable('domain_events', tenant))).toHaveLength(2);
  });
  it('read-only memberships cannot trigger hierarchy writes', async () => {
    membership(); grant('allow', 'organisation-node');
    seed(tenantTable('schools', tenant), [{ id: school, schoolId: school, tenantId: tenant, status: 'active', name: 'Existing school' }]);
    const response = await request('/api/platform/organisation-nodes?tenantId=' + tenant);
    expect(response.status).toBe(200); expect(calls).toHaveLength(0);
  });
  it('preserves membership/index metadata and attributes writes to the actor', async () => {
    membership({ isTenantSuperAdmin: true });
    seed(tenantTable('tenant_roles', tenant), [{ id: 'role-02', tenantId: tenant, status: 'active' }]);
    seed(tenantTable('tenant_memberships', tenant), [member({ isTenantSuperAdmin: true }), member({ id: 'other-user', userId: 'other-user', version: 2 })]);
    seed('user_tenants_other-user', [{ id: tenant, tenantId: tenant, status: 'active', roles: ['role-01'], role: null, custom: 'retained' }]);
    const response = await request('/api/platform/memberships/other-user/roles?tenantId=' + tenant, 'PUT', { roleIds: ['role-02'] });
    expect(response.status).toBe(200);
    expect(rows('user_tenants_other-user')[0].custom).toBe('retained');
    expect(rows(tenantTable('tenant_memberships', tenant)).find(x => x.id === 'other-user').version).toBe(3);
    expect(rows(tenantTable('audit_events', tenant))[0].actorId).toBe('actor-01');
  });
  it('rejects foreign-tenant membership role assignment without writes', async () => {
    membership({ isTenantSuperAdmin: true });
    seed(tenantTable('tenant_roles', tenant), [{ id: 'role-02', tenantId: tenant, status: 'active' }]);
    seed(tenantTable('tenant_memberships', tenant), [member({ isTenantSuperAdmin: true }), member({ id: 'other-user', userId: 'other-user', tenantId: 'tenant-02' })]);
    const response = await request('/api/platform/memberships/other-user/roles?tenantId=' + tenant, 'PUT', { roleIds: ['role-02'] });
    expect(response.status).toBe(404); expect(calls).toHaveLength(0);
  });
  it('rejects cross-school teaching references on the legacy sibling endpoint', async () => {
    membership({ isTenantSuperAdmin: true });
    seed(tenantTable('schools', tenant), [{ id: school, tenantId: tenant, status: 'active' }]);
    seed(tenantTable('class_groups', tenant), [{ id: 'class-01', tenantId: tenant, schoolId: 'school-02', status: 'active' }]);
    const response = await request('/api/platform/teaching-assignments?tenantId=' + tenant, 'POST', { teacherUserId: 'actor-01', schoolId: school, classId: 'class-01', subjectId: 'subject-01', academicYearId: 'year-01' });
    expect(response.status).toBe(400); expect(calls).toHaveLength(0);
  });
  it('does not replay completed student registrations after school access is removed', async () => {
    membership({ schoolIds: ['school-02'] }); grant();
    seed(tenantTable('student_registration_intents', tenant), [{ id: 'intent-01', tenantId: tenant, createdBy: 'actor-01', status: 'completed', studentId: 'student-01', studentNumber: 'unchanged' }]);
    seed(tenantTable('students', tenant), [{ id: 'student-01', tenantId: tenant, schoolId: school, status: 'active' }]);
    const response = await request('/api/students?tenantId=' + tenant, 'POST', { registrationIntentId: 'intent-01' });
    expect(response.status).toBe(404); expect(calls).toHaveLength(0);
  });
});