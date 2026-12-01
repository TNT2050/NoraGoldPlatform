const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

async function freePort() {
  const s = net.createServer();
  await new Promise(resolve => s.listen(0, "127.0.0.1", resolve));
  const port = s.address().port;
  await new Promise(resolve => s.close(resolve));
  return port;
}

test("only configured owner can approve; pending trades do not change balances", { timeout: 30000 }, async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nora-gold-test-"));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      RAILWAY_ENVIRONMENT_NAME: "test",
      PORT: String(port),
      DATA_FILE: path.join(dataDir, "data.json"),
      TEST_OTP: "123456",
      TEST_FEED_JSON: JSON.stringify({ melt: 100000000, g18: 25000000 }),
      ADMIN_PHONE: "09111111111",
      OPERATOR_PHONES: "",
      FEED_MAX_AGE_MS: "120000",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });

  const base = `http://127.0.0.1:${port}`;
  async function request(path, method = "GET", body, token) {
    const response = await fetch(base + path, {
      signal: AbortSignal.timeout(4000),
      method,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function login(phone) {
    let r = await request("/api/otp/request", "POST", { phone });
    assert.equal(r.status, 200);
    r = await request("/api/otp/verify", "POST", { phone, code: "123456" });
    assert.equal(r.status, 200);
    return r.body.token;
  }

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(base + "/api/board", { signal: AbortSignal.timeout(2500) });
        if (r.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, "server did not start: " + stderr);

    const board = await request("/api/board");
    assert.equal(board.status, 200);
    const unit = board.body.board.g18.buy;

    const admin = await login("09111111111");
    const customer = await login("09222222222");
    for (const token of [admin, customer]) {
      const r = await request("/api/me", "PUT", { firstName: "آزمایش", lastName: "کاربر" }, token);
      assert.equal(r.status, 200);
    }

    const created = await request("/api/trades", "POST", {
      item: "g18", dir: "cust_buy", weight: 0.1, unit
    }, customer);
    assert.equal(created.status, 201);
    assert.equal(created.body.status, "pending");

    const before = await request("/api/me", "GET", undefined, customer);
    assert.equal(before.body.balance, 0);
    assert.equal(before.body.gold, 0);

    const forbidden = await request(`/api/trades/${created.body.id}/approve`, "POST", {}, customer);
    assert.equal(forbidden.status, 403);

    const approved = await request(`/api/trades/${created.body.id}/approve`, "POST", {}, admin);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.status, "approved");

    const after = await request("/api/me", "GET", undefined, customer);
    assert.ok(after.body.balance > 0, "approved customer-buy should update the rial balance");
    assert.ok(after.body.gold < 0, "approved customer-buy should update the gold balance");

    const duplicate = await request(`/api/trades/${created.body.id}/approve`, "POST", {}, admin);
    assert.equal(duplicate.status, 409);

    assert.equal((await request("/api/admin/audit", "GET", undefined, admin)).status, 200);
    assert.equal((await request("/api/admin/audit", "GET", undefined, customer)).status, 403);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise(resolve => child.once("exit", resolve)),
      new Promise(resolve => setTimeout(resolve, 1500)),
    ]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test("production OTP endpoint stays closed until a real SMS adapter exists", { timeout: 20000 }, async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nora-gold-test-"));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      RAILWAY_ENVIRONMENT_NAME: "production",
      PORT: String(port),
      DATA_FILE: path.join(dataDir, "data.json"),
      SMS_API_KEY: "",
      TEST_OTP: "",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    let serverReady = false;
    for (let i = 0; i < 80; i++) {
      try {
        const health = await fetch(base + "/api/board", { signal: AbortSignal.timeout(2500) });
        if (health.ok) { serverReady = true; break; }
      } catch {}
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(serverReady, true, "production test server did not start: " + stderr);

    let result;
    for (let i = 0; i < 80; i++) {
      try {
        const response = await fetch(base + "/api/otp/request", {
          signal: AbortSignal.timeout(3000),
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ phone: "09111111111" }),
        });
        if (response.status === 503) {
          result = { status: response.status, body: await response.json() };
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(result?.status, 503);
    assert.match(result.body.error, /سرویس ارسال واقعی/);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise(resolve => child.once("exit", resolve)),
      new Promise(resolve => setTimeout(resolve, 1500)),
    ]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
