"use strict";

const INTERVAL_MINUTES = 15;
const STALE_MINUTES = 35;
const RUNNING_MINUTES = 15;
const MINUTE = 60000;
const AUTH_CODES = new Set([
    "invalid_grant", "invalid_client", "unauthorized_client",
    "invalid_token", "access_denied", "authError", "insufficientPermissions"
]);
const MESSAGES = {
    auth: "Gmail authorization needs to be renewed. Reconnect Gmail in Settings.",
    config: "Gmail synchronization is not configured. Check the backend OAuth variables.",
    temporary: "Gmail synchronization failed. Try again or check the backend logs."
};

function configured(env = process.env) {
    return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
}

function configurationError() {
    const error = new Error("Gmail synchronization is not configured");
    error.code = "GMAIL_NOT_CONFIGURED";
    return error;
}

// Do not persist or return provider error bodies, tokens, email addresses or URLs.
function classify(error) {
    if (error?.code === "GMAIL_NOT_CONFIGURED") return "config";
    const data = error?.response?.data;
    const codes = [error?.code, error?.message, data?.error,
        ...(Array.isArray(data?.error?.errors) ? data.error.errors.map(e => e?.reason) : [])];
    if (codes.some(code => AUTH_CODES.has(code)) ||
        Number(error?.response?.status ?? error?.status ?? error?.code) === 401) {
        return "auth";
    }
    return "temporary";
}

function safeCounts(result) {
    const counts = {};
    for (const key of ["emailsChecked", "inserted", "duplicates", "skipped", "alreadyProcessed"]) {
        const n = Number(result?.[key]);
        if (Number.isSafeInteger(n) && n >= 0) counts[key] = n;
    }
    return counts;
}

function asIso(value) {
    if (!value) return null;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function describe(row = {}, isConfigured = true, now = Date.now()) {
    const lastAttemptAt = asIso(row.last_attempt_at);
    const lastFinishedAt = asIso(row.last_finished_at);
    const lastSuccessAt = asIso(row.last_success_at);
    const lastScheduledAt = asIso(row.last_scheduled_at);
    const nextExpectedAt = lastScheduledAt
        ? new Date(Date.parse(lastScheduledAt) + INTERVAL_MINUTES * MINUTE).toISOString()
        : null;
    const overdue = Boolean(lastScheduledAt && now - Date.parse(lastScheduledAt) > STALE_MINUTES * MINUTE);
    const running = Boolean(row.running && lastAttemptAt && now - Date.parse(lastAttemptAt) < RUNNING_MINUTES * MINUTE);
    const stale = Boolean(lastSuccessAt && now - Date.parse(lastSuccessAt) > STALE_MINUTES * MINUTE);
    let status = "unknown";
    if (!isConfigured || row.last_outcome === "config") status = "configuration_missing";
    else if (row.last_outcome === "auth") status = "authentication_failed";
    else if (running) status = "syncing";
    else if (row.running || row.last_outcome === "temporary") status = "failed";
    else if (overdue || stale) status = "overdue";
    else if (lastSuccessAt && row.last_outcome === "success") status = "healthy";
    return {
        status, running, lastAttemptAt, lastFinishedAt, lastSuccessAt,
        lastScheduledAt, nextExpectedAt, scheduleOverdue: overdue,
        intervalMinutes: INTERVAL_MINUTES, staleMinutes: STALE_MINUTES,
        lastResult: row.last_result ? safeCounts(row.last_result) : null,
        alertQueuedAt: asIso(row.alert_queued_at)
    };
}

function createSyncHealth(pool, notifyAuthenticationFailure) {
    let schemaPromise;
    async function migrate() {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            // Prevent concurrent cold starts from racing CREATE TABLE.
            await client.query("SELECT pg_advisory_xact_lock(7216543002::bigint)");
            await client.query(`
                CREATE TABLE IF NOT EXISTS gmail_sync_health (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    running BOOLEAN NOT NULL DEFAULT FALSE,
                    last_attempt_at TIMESTAMPTZ,
                    last_finished_at TIMESTAMPTZ,
                    last_success_at TIMESTAMPTZ,
                    last_scheduled_at TIMESTAMPTZ,
                    last_outcome TEXT,
                    last_result JSONB,
                    alert_attempted_at TIMESTAMPTZ,
                    alert_queued_at TIMESTAMPTZ
                )
            `);
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK").catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    function ensureSchema() {
        if (!schemaPromise) {
            schemaPromise = migrate().catch(error => {
                schemaPromise = undefined;
                throw error;
            });
        }
        return schemaPromise;
    }

    // Tracking is best-effort; never allow a health-monitor failure to stop imports.
    async function safe(label, operation) {
        try {
            return await operation();
        } catch {
            console.warn("Gmail sync health:", label, "failed");
            return undefined;
        }
    }

    async function start(source) {
        await ensureSchema();
        await pool.query(`
            INSERT INTO gmail_sync_health (id, running, last_attempt_at, last_scheduled_at)
            VALUES (1, TRUE, clock_timestamp(), CASE WHEN $1::boolean THEN clock_timestamp() END)
            ON CONFLICT (id) DO UPDATE SET
                running = TRUE,
                last_attempt_at = EXCLUDED.last_attempt_at,
                last_scheduled_at = COALESCE(EXCLUDED.last_scheduled_at, gmail_sync_health.last_scheduled_at)
        `, [source === "scheduled"]);
        return true;
    }

    async function success(result) {
        await pool.query(`
            UPDATE gmail_sync_health SET running = FALSE,
                last_finished_at = clock_timestamp(), last_success_at = clock_timestamp(),
                last_outcome = 'success', last_result = $1::jsonb,
                alert_attempted_at = NULL, alert_queued_at = NULL
            WHERE id = 1
        `, [JSON.stringify(safeCounts(result))]);
    }

    async function failure(kind) {
        await pool.query(`
            UPDATE gmail_sync_health SET running = FALSE,
                last_finished_at = clock_timestamp(), last_outcome = $1
            WHERE id = 1
        `, [kind]);
        if (kind !== "auth" && kind !== "config") return;

        // Once per unresolved incident after Expo accepts a ticket. If enqueue
        // fails, allow another attempt after 15 minutes; do not spam manual retries.
        const claim = await pool.query(`
            UPDATE gmail_sync_health SET alert_attempted_at = clock_timestamp()
            WHERE id = 1 AND alert_queued_at IS NULL AND
                (alert_attempted_at IS NULL OR alert_attempted_at <= clock_timestamp() - INTERVAL '15 minutes')
            RETURNING id
        `);
        if (claim.rowCount && await notifyAuthenticationFailure()) {
            await pool.query("UPDATE gmail_sync_health SET alert_queued_at = clock_timestamp() WHERE id = 1");
        }
    }

    return {
        // Called only inside the existing cross-instance sync advisory lock.
        async run(source, work) {
            const tracked = await safe("start", () => start(source));
            try {
                const result = await work();
                if (tracked) {
                    if (result?.busy) {
                        await safe("busy", () => pool.query(
                            "UPDATE gmail_sync_health SET running = FALSE WHERE id = 1"
                        ));
                    } else {
                        await safe("success", () => success(result));
                    }
                }
                return result;
            } catch (error) {
                if (tracked) await safe("failure", () => failure(classify(error)));
                throw error;
            }
        },
        async read(isConfigured = configured()) {
            await ensureSchema();
            const result = await pool.query("SELECT * FROM gmail_sync_health WHERE id = 1");
            return describe(result.rows[0] || {}, isConfigured);
        }
    };
}

module.exports = { createSyncHealth, configured, configurationError, classify, describe, MESSAGES };
