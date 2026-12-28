"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createSyncHealth, classify, describe, configured, configurationError } = require("./syncHealth");

function fakePool() {
    let row, now = Date.now(), migrations = 0, failMigration = false;
    const calls = [];
    const time = () => new Date(now);
    const client = {
        async query(sql) {
            if (sql.includes("CREATE TABLE")) {
                migrations++;
                if (failMigration) throw Error("mock migration failure");
            }
            return { rows: [] };
        },
        release() {}
    };
    return {
        calls, connect: async () => client,
        get row() { return row; },
        get migrations() { return migrations; },
        advance: minutes => { now += minutes * 60000; },
        failMigration(value) { failMigration = value; },
        async query(sql, args = []) {
            const q = sql.trim();
            calls.push(q);
            if (q.startsWith("INSERT INTO gmail_sync_health")) {
                row ||= {};
                row.running = true;
                row.last_attempt_at = time();
                if (args[0]) row.last_scheduled_at = time();
                return { rowCount: 1 };
            }
            if (q.startsWith("SELECT * FROM gmail_sync_health")) return { rows: row ? [{...row}] : [] };
            if (q.includes("last_outcome = 'success'")) {
                Object.assign(row, {running:false,last_finished_at:time(),last_success_at:time(),
                    last_outcome:"success",last_result:JSON.parse(args[0]),alert_attempted_at:null,alert_queued_at:null});
                return { rowCount: 1 };
            }
            if (q.includes("last_outcome = $1")) {
                Object.assign(row, {running:false,last_finished_at:time(),last_outcome:args[0]});
                return { rowCount: 1 };
            }
            if (q.includes("SET alert_attempted_at")) {
                if (row.alert_queued_at || (row.alert_attempted_at && now - +row.alert_attempted_at < 900000)) {
                    return { rowCount: 0 };
                }
                row.alert_attempted_at = time();
                return { rowCount: 1 };
            }
            if (q.includes("SET alert_queued_at")) {
                row.alert_queued_at = time();
                return { rowCount: 1 };
            }
            if (q.includes("SET running = FALSE")) {
                row.running = false;
                return { rowCount: 1 };
            }
            throw Error("Unexpected mock query: " + q);
        }
    };
}
const stats = { emailsChecked: 5, inserted: 2, skipped: 0, duplicates: 1, alreadyProcessed: 2 };
const invalidGrant = () => { throw Object.assign(Error("invalid_grant"), { response: { data: { error: "invalid_grant", secret: "never-return-this" } } }); };

test("status classification: no history, healthy, active, interrupted, stale, expired authorization, missing config", () => {
    const now = Date.now();
    const ago = m => new Date(now - m*60000);
    assert.equal(describe({}, true, now).status, "unknown");
    assert.equal(describe({}, false, now).status, "configuration_missing");
    assert.equal(describe({last_outcome:"success",last_success_at:ago(1)},true,now).status,"healthy");
    assert.equal(describe({running:true,last_attempt_at:ago(3)},true,now).status,"syncing");
    assert.equal(describe({running:true,last_attempt_at:ago(20)},true,now).status,"failed");
    assert.equal(describe({last_outcome:"success",last_success_at:ago(36)},true,now).status,"overdue");
    const late = describe({last_outcome:"success",last_success_at:ago(1),last_scheduled_at:ago(36)},true,now);
    assert.equal(late.status,"overdue");
    assert.equal(late.scheduleOverdue,true);
    assert.equal(late.nextExpectedAt,ago(21).toISOString());
    assert.equal(describe({last_outcome:"auth",running:true,last_attempt_at:ago(1)},true,now).status,"authentication_failed");
    assert.equal(describe({last_outcome:"temporary"},true,now).status,"failed");
});

test("OAuth errors have safe categories; unrelated HTTP quota errors do not masquerade as authorization", () => {
    assert.equal(classify(Error("invalid_grant")), "auth");
    assert.equal(classify({response:{data:{error:"invalid_client"}}}), "auth");
    assert.equal(classify({response:{status:401}}), "auth");
    assert.equal(classify({response:{status:403,data:{error:{errors:[{reason:"insufficientPermissions"}]}}}}), "auth");
    assert.equal(classify({response:{status:403,data:{error:{errors:[{reason:"rateLimitExceeded"}]}}}}), "temporary");
    assert.equal(classify(configurationError()),"config");
    assert.equal(configured({GOOGLE_CLIENT_ID:"id",GOOGLE_CLIENT_SECRET:"secret",GOOGLE_REFRESH_TOKEN:"token"}),true);
    assert.equal(configured({GOOGLE_CLIENT_ID:"id"}),false);
});

test("one auth alert per incident, persistent status across cold starts, reset after recovery", async () => {
    const pool = fakePool();
    let alerts = 0;
    const notify = async () => { alerts++; return true; };
    let monitor = createSyncHealth(pool, notify);
    await monitor.run("scheduled", async () => stats);
    const healthy = await monitor.read(true);
    assert.equal(healthy.status,"healthy");
    assert.deepEqual(healthy.lastResult, stats);
    assert.ok(healthy.lastScheduledAt);
    await assert.rejects(monitor.run("scheduled",invalidGrant),/invalid_grant/);
    monitor = createSyncHealth(pool, notify); // New serverless instance
    const failed = await monitor.read(true);
    assert.equal(failed.status,"authentication_failed");
    assert.equal(failed.lastSuccessAt,healthy.lastSuccessAt);
    assert.ok(failed.alertQueuedAt);
    assert.equal(JSON.stringify(failed).includes("never-return-this"),false);
    pool.advance(16);
    await assert.rejects(monitor.run("scheduled",invalidGrant),/invalid_grant/);
    assert.equal(alerts,1);
    const scheduled = (await monitor.read(true)).lastScheduledAt;
    await monitor.run("manual",async()=>({...stats,token:"not-public"}));
    assert.equal((await monitor.read(true)).lastScheduledAt,scheduled);
    assert.equal(pool.row.alert_queued_at,null);
    assert.equal(pool.row.last_result.token,undefined);
    await assert.rejects(monitor.run("manual",invalidGrant),/invalid_grant/);
    assert.equal(alerts,2);
});

test("failed enqueue retries only after interval; temporary failure has no auth alert", async () => {
    const pool=fakePool();
    let alerts=0;
    const monitor=createSyncHealth(pool,async()=>++alerts>1);
    await assert.rejects(monitor.run("scheduled",() => {throw Error("timeout");}),/timeout/);
    assert.equal(alerts,0);
    await assert.rejects(monitor.run("scheduled",invalidGrant),/invalid_grant/);
    await assert.rejects(monitor.run("manual",invalidGrant),/invalid_grant/);
    assert.equal(alerts,1);
    pool.advance(15);
    await assert.rejects(monitor.run("scheduled",invalidGrant),/invalid_grant/);
    assert.equal(alerts,2);
    assert.ok(pool.row.alert_queued_at);
});

test("monitor migration failure never stops sync and retries on next attempt", async () => {
    const pool=fakePool();
    const monitor=createSyncHealth(pool,async()=>false);
    pool.failMigration(true);
    assert.deepEqual(await monitor.run("manual",async()=>stats),stats);
    assert.equal(pool.migrations,1);
    pool.failMigration(false);
    await monitor.run("manual",async()=>stats);
    assert.equal(pool.migrations,2);
    assert.equal((await monitor.read(true)).status,"healthy");
});

test("health endpoint accepts only access key, cron secret remains limited to POST /sync", () => {
    const src=fs.readFileSync(__dirname+"/index.js","utf8");
    const start=src.indexOf('app.use((req, res, next) => {',src.indexOf('res.setHeader("Cache-Control"')+1);
    // Locate actual authorization middleware, not cache-header middleware.
    const authStart=src.lastIndexOf('app.use((req, res, next) => {',src.indexOf('const action = req.path.match'));
    assert.ok(authStart>=start);
    let middleware;
    new Function("app",src.slice(authStart,src.indexOf("// GOOGLE OAUTH",authStart)))({use(fn){middleware=fn;}});
    const oldKey=process.env.MOBILE_DEV_KEY,oldCron=process.env.CRON_SECRET;
    process.env.MOBILE_DEV_KEY="test-key"; process.env.CRON_SECRET="test-cron";
    function call(method,path,key,bearer) {
        const req={method,path,get:n=>n==="x-dev-key"?key:n==="authorization"?bearer:undefined};
        let code;
        const res={status(n){code=n;return this;},send(){},json(){}};
        middleware(req,res,()=>code=200);
        return {code,source:req.syncSource};
    }
    try {
        assert.equal(call("GET","/sync/health").code,401);
        assert.equal(call("GET","/sync/health",null,"Bearer test-cron").code,401);
        assert.equal(call("GET","/sync/health","test-key").code,200);
        assert.deepEqual(call("POST","/sync",null,"Bearer test-cron"),{code:200,source:"scheduled"});
        assert.deepEqual(call("POST","/sync","test-key"),{code:200,source:"manual"});
        assert.equal(call("GET","/auth/google","test-key").code,403);
    } finally {
        if(oldKey===undefined)delete process.env.MOBILE_DEV_KEY;else process.env.MOBILE_DEV_KEY=oldKey;
        if(oldCron===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=oldCron;
    }
});
