const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_ROUTES = ['/admin', '/admin/survey', '/admin/survey/test-report-id', '/test-email?to=nobody@example.invalid'];
const TEST_PASSWORD = 'admin-auth-test-only';

function basicAuth(user, password) {
  return 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
}

async function withAdminServer({ adminPassword, extraEnv = {}, stubEmail = false }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drlyra-admin-auth-'));
  let proc;
  try {
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'feedback.json'), JSON.stringify({
      survey: {
        reportId: 'test-report-id',
        accuracy: 5,
        section: 'test',
        nps: 10,
        createdAt: new Date().toISOString(),
      },
    }));
    if (stubEmail) {
      fs.writeFileSync(path.join(dir, 'stub-resend.js'), `
        const Module = require('module');
        const originalLoad = Module._load;
        Module._load = function (request, parent, isMain) {
          if (request === 'resend') {
            return {
              Resend: class Resend {
                constructor() {
                  this.emails = {
                    async send() { return { data: { id: 'stubbed' }, error: null }; },
                  };
                }
              },
            };
          }
          return originalLoad.apply(this, arguments);
        };
      `);
    }
    const port = String(3200 + Math.floor(Math.random() * 200));
    const env = {
      PATH: process.env.PATH,
      PORT: port,
      ANTHROPIC_API_KEY: 'isolated-test-key',
      ...extraEnv,
    };
    if (adminPassword !== undefined) env.ADMIN_PASSWORD = adminPassword;
    const args = stubEmail ? ['-r', './stub-resend.js', 'server.js'] : ['server.js'];
    proc = spawn(process.execPath, args, {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Test server startup timed out:\n' + output)), 10000);
      const onData = (chunk) => {
        output += String(chunk);
        if (output.includes('is ready')) { clearTimeout(timer); resolve(); }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Test server exited ${code}:\n${output}`)); });
    });
    await fn({ base: `http://127.0.0.1:${port}`, getOutput: () => output });
  } finally {
    if (proc && proc.exitCode === null) {
      await new Promise((resolve) => { proc.once('exit', resolve); proc.kill(); });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('unset ADMIN_PASSWORD returns 503 on all admin routes', async () => {
  await withAdminServer({}, async ({ base, getOutput }) => {
    for (const route of ADMIN_ROUTES) {
      const unauthenticated = await fetch(base + route);
      assert.equal(unauthenticated.status, 503, route);
      assert.equal(await unauthenticated.text(), 'Admin is not configured');
      const withCreds = await fetch(base + route, { headers: { Authorization: basicAuth('admin', TEST_PASSWORD) } });
      assert.equal(withCreds.status, 503, route + ' with credentials');
      assert.equal(await withCreds.text(), 'Admin is not configured');
    }
    assert.match(getOutput(), /Admin is not configured/);
  });
});

test('empty ADMIN_PASSWORD returns 503 on all admin routes', async () => {
  await withAdminServer({ adminPassword: '' }, async ({ base }) => {
    for (const route of ADMIN_ROUTES) {
      const response = await fetch(base + route, { headers: { Authorization: basicAuth('admin', '') } });
      assert.equal(response.status, 503, route);
      assert.equal(await response.text(), 'Admin is not configured');
    }
  });
});

test('wrong admin credentials return 401 on all admin routes', async () => {
  await withAdminServer({ adminPassword: TEST_PASSWORD }, async ({ base }) => {
    for (const route of ADMIN_ROUTES) {
      const missing = await fetch(base + route);
      assert.equal(missing.status, 401, route + ' missing auth');
      assert.equal(missing.headers.get('www-authenticate'), 'Basic realm="Dr. Lyra Admin"');
      assert.equal(await missing.text(), 'Unauthorized');
      const wrong = await fetch(base + route, { headers: { Authorization: basicAuth('admin', 'wrong-password') } });
      assert.equal(wrong.status, 401, route + ' wrong password');
      assert.equal(wrong.headers.get('www-authenticate'), 'Basic realm="Dr. Lyra Admin"');
      const wrongUser = await fetch(base + route, { headers: { Authorization: basicAuth('not-admin', TEST_PASSWORD) } });
      assert.equal(wrongUser.status, 401, route + ' wrong user');
    }
  });
});

test('correct admin credentials return the normal route response', async () => {
  await withAdminServer({
    adminPassword: TEST_PASSWORD,
    stubEmail: true,
    extraEnv: { RESEND_API_KEY: 'stub-resend-key' },
  }, async ({ base }) => {
    const headers = { Authorization: basicAuth('admin', TEST_PASSWORD) };
    const admin = await fetch(base + '/admin', { headers });
    assert.equal(admin.status, 200);
    assert.match(await admin.text(), /Dr\. Lyra — Admin/);

    const survey = await fetch(base + '/admin/survey', { headers });
    assert.equal(survey.status, 200);
    assert.match(await survey.text(), /Survey Responses/);

    const surveyDetail = await fetch(base + '/admin/survey/test-report-id', { headers });
    assert.equal(surveyDetail.status, 200);
    assert.match(await surveyDetail.text(), /Survey Response/);

    const email = await fetch(base + '/test-email?to=nobody@example.invalid', { headers });
    assert.equal(email.status, 200);
    assert.match(await email.text(), /Email sent to nobody@example\.invalid/);
  });
});
