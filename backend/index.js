const express = require("express");
const pool = require("./db");
const { splitAmounts } = require("./splitAmounts");
const { normalizeMerchant } = require("./dataTools");
const { google } = require("googleapis");
const { createSyncHealth, configured, configurationError, classify, MESSAGES } = require("./syncHealth");


const crypto = require("crypto");

const app = express();


app.disable("x-powered-by");

app.use((req, res, next) => {
    const origin = req.headers.origin;

    res.setHeader("Cache-Control", "no-store");
    res.vary("Origin");

    if (origin && origin === process.env.WEB_ORIGIN) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader(
            "Access-Control-Allow-Methods",
            "GET, POST, PATCH, PUT, DELETE, OPTIONS"
        );
        res.setHeader(
            "Access-Control-Allow-Headers",
            "Content-Type, X-Dev-Key, X-Hidden-Token"
        );

        if (req.method === "OPTIONS") {
            return res.sendStatus(204);
        }
    }

    if (req.method === "OPTIONS") {
        return res.sendStatus(403);
    }

    next();
});

app.use(express.json());
app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
});

app.use((req, res, next) => {


    if (req.method === "GET" && req.path === "/") {
        return next();
    }

    if (["/auth/google", "/oauth2callback",
         "/gmail/transactions"].includes(req.path)) {
        return res.status(403).send("Access denied");
    }

    const action = req.path.match(
        /^\/transactions\/[^/]+\/(reason|category|shares|visibility)\/?$/
    )?.[1];

    const allowed =
        (["GET","POST"].includes(req.method) &&
            req.path === "/repayment-matches") ||
        (["PUT","DELETE"].includes(req.method) &&
            req.path === "/push-device") ||
        (["GET", "POST"].includes(req.method) && req.path === "/transactions") ||
        (req.method === "PATCH" && /^\/transactions\/[^/]+\/?$/.test(req.path)) ||
        (req.method === "GET" && ["/hidden/status", "/hidden/transactions"].includes(req.path)) ||
        (req.method === "POST" && ["/hidden/setup", "/hidden/unlock", "/hidden/change", "/hidden/reset"].includes(req.path)) ||
        (req.method === "PATCH" && ["reason", "category", "visibility"].includes(action)) ||
        (["GET", "POST"].includes(req.method) && action === "shares") ||
        (req.method === "DELETE" && /^\/transactions\/[^/]+\/?$/.test(req.path)) ||
        (req.method === "GET" && ["/exports","/trash","/friends/statement"].includes(req.path)) ||
        (["GET","PUT","DELETE"].includes(req.method) && req.path === "/category-rules") ||
        (req.method === "POST" && /^\/trash\/[^/]+\/restore\/?$/.test(req.path)) ||
        (req.method === "GET" && req.path === "/balances") ||
        (["GET", "PATCH", "DELETE"].includes(req.method) && req.path === "/friends") ||
        (req.method === "POST" && req.path === "/friends/restore") ||
        (["GET", "PUT", "DELETE"].includes(req.method) && req.path === "/budgets") ||
        (["GET", "POST"].includes(req.method) && req.path === "/settlements") ||
        (req.method === "POST" && req.path === "/sync") ||
        (req.method === "GET" && req.path === "/sync/health") ||
        (req.method === "GET" && req.path === "/sync/preview") ||
        (["PATCH", "DELETE"].includes(req.method) && /^\/settlements\/\d+$/.test(req.path));

    console.log(
        "API CHECK:",
        req.method,
        req.path.replace(/^\/(transactions|trash)\/[^/]+/, "/$1/:id"),
        "Allowed:",
        allowed
    );

    if (!allowed) {
        return res.status(403).send("Access denied");
    }

    
const validSchedule =
    req.method === "POST" &&
    req.path === "/sync" &&
    !!process.env.CRON_SECRET &&
    req.get("authorization") === "Bearer " + process.env.CRON_SECRET;

    if (!validSchedule && (
        !process.env.MOBILE_DEV_KEY ||
        req.get("x-dev-key") !== process.env.MOBILE_DEV_KEY
    ))
 {
        return res.status(401).send("Unauthorized");
    }


    req.syncSource = validSchedule ? "scheduled" : "manual";
    if (req.path === "/sync/preview" &&
        (!process.env.GOOGLE_REFRESH_TOKEN ||
         !process.env.GOOGLE_CLIENT_ID ||
         !process.env.GOOGLE_CLIENT_SECRET)) {
        return res.status(503).json({
            message: "Gmail synchronization is not configured",
            missing: [
                "GOOGLE_CLIENT_ID",
                "GOOGLE_CLIENT_SECRET",
                "GOOGLE_REFRESH_TOKEN"
            ].filter(name => !process.env[name])
        });
    }

    next();
});

// GOOGLE OAUTH

const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
);

async function loadTokens() {

    const result = await pool.query(
        "SELECT tokens FROM oauth_tokens WHERE id = 1"
    );

    return result.rowCount === 0
        ? null
        : result.rows[0].tokens;
}

async function saveTokens(tokens) {

    await pool.query(
        "INSERT INTO oauth_tokens (id, tokens, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = now()",
        [JSON.stringify(tokens)]
    );
}


if (process.env.GOOGLE_REFRESH_TOKEN) {
    oauth2Client.setCredentials({
        refresh_token: process.env.GOOGLE_REFRESH_TOKEN
    });
}

app.get("/", (req, res) => {
    res.send("FamExpenseTracker Backend is running!");
});

let pendingState = null;

app.get("/auth/google", (req, res) => {

    pendingState = crypto.randomBytes(32).toString("hex");

    const url = oauth2Client.generateAuthUrl({
        access_type: "offline",
        prompt: "consent",
        scope: [
            "https://www.googleapis.com/auth/gmail.readonly"
        ],
        state: pendingState
    });

    res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {

    const { code, state } = req.query;

    if (!pendingState || state !== pendingState) {
        return res.status(400).send("Invalid OAuth state");
    }

    pendingState = null;

    if (typeof code !== "string") {
        return res.status(400).send("Authorization unsuccessful");
    }

    try {

        const { tokens } = await oauth2Client.getToken(code);

        oauth2Client.setCredentials(tokens);

        await saveTokens(tokens);

        res.send("Gmail connected successfully!");

    } catch (error) {

        console.log(error.message);

        res.status(500).send("Authorization failed");
    }
});

// GMAIL TRANSACTION EXTRACTION

app.get("/gmail/transactions", async (req, res) => {

    try {

        const gmail = google.gmail({
            version: "v1",
            auth: oauth2Client
        });

        const messages = [];

        let pageToken;

        do {

            const response = await gmail.users.messages.list({
                userId: "me",
                q: 'from:no-reply@famapp.in {subject:"Your payment of" subject:"You received"}',
                maxResults: 100,
                pageToken: pageToken
            });

            messages.push(
                ...(response.data.messages || [])
            );

            pageToken = response.data.nextPageToken;

        } while (pageToken);

        const transactions = [];

        let skipped = 0;

        for (let i = 0; i < messages.length; i++) {

            await new Promise(resolve =>
                setTimeout(resolve, 1000)
            );

            console.log(
                "Processing " + (i + 1) + "/" + messages.length
            );

            const email = await gmail.users.messages.get({
                userId: "me",
                id: messages[i].id,
                format: "full"
            });

            const plainPart = (
                email.data.payload.parts || []
            ).find(
                part => part.mimeType === "text/plain"
            );

            if (!plainPart || !plainPart.body?.data) {

                skipped++;

                continue;
            }

            const body = Buffer.from(
                plainPart.body.data,
                "base64url"
            ).toString("utf8");

            const text = body.replace(/\s+/g, " ").trim();

            const match = text.match(
                /successfully (paid|received) ₹([\d,.]+) (?:to|from) (.+?) at (.*?) IST, (.*?) with transaction ID ([\w-]+)/i
            );

            if (!match) {

                skipped++;

                continue;
            }

            let type = "DEBIT";

            if (match[1].toLowerCase() === "received") {
                type = "CREDIT";
            }

            transactions.push({
                amount: Number(match[2].replace(/,/g, "")),
                person: match[3],
                time: match[4],
                date: match[5],
                transactionId: match[6],
                type: type,
                status: "SUCCESS",
                reason: null
            });
        }

        res.json({
            total: transactions.length,
            skipped: skipped,
            transactions: transactions
        });

    } catch (error) {

        console.log(error.message);

        res.status(500).send("Failed to retrieve emails");
    }
});

// GET ALL TRANSACTIONS

app.get("/transactions", async (req, res) => {

    try {
        await ensureFeatureSchema();

        const result = await pool.query(
            "SELECT t.*, (EXISTS (SELECT 1 FROM expense_shares x WHERE x.transaction_id=t.transaction_id) OR EXISTS (SELECT 1 FROM settlements p WHERE p.source_transaction_id=t.transaction_id)) AS core_locked, to_char(t.occurred_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM') AS month, COALESCE(s.owed,0) AS friends_share, CASE WHEN t.type='DEBIT' THEN GREATEST(t.amount-COALESCE(s.owed,0),0) ELSE 0 END AS personal_amount FROM transactions t LEFT JOIN (SELECT transaction_id, SUM(owed_amount) AS owed FROM expense_shares GROUP BY transaction_id) s USING(transaction_id) ORDER BY t.occurred_at DESC"
        );

        // Return individual details only for visible rows. Hidden payments still
        // contribute aggregate amounts per month/category to financial totals.
        const transactions = [];
        const aggregates = new Map();
        for (const t of result.rows) {
            if (!t.hidden) { transactions.push(t); continue; }
            const key = JSON.stringify([t.month,t.type,t.category]);
            if (!aggregates.has(key)) aggregates.set(key,{
                month:t.month,type:t.type,category:t.category,
                amount:0,personal_amount:0
            });
            const summary = aggregates.get(key);
            summary.amount += Number(t.amount);
            summary.personal_amount += Number(t.personal_amount);
        }
        res.json({
            total: result.rows.length,
            transactions,
            hiddenSummary:[...aggregates.values()]
        });

    } catch (error) {

        console.log(error.message);

        res.status(500).send("Failed to fetch transactions");
    }
});

// SYNC PREVIEW

app.get("/sync/preview", async (req, res) => {

    try {
        await ensureFeatureSchema();

        const result = await pool.query(
            "SELECT GREATEST((SELECT MAX(COALESCE((original_import->>'occurred_at')::timestamptz, occurred_at)) FROM transactions WHERE entry_source='GMAIL'), (SELECT MAX(occurred_at) FROM deleted_transactions WHERE entry_source='GMAIL')) AS latest"
        );

        const latest = result.rows[0].latest;

        if (!latest) {

            return res.json({
                latestSavedTransaction: null,
                matchingEmails: 0,
                morePages: false
            });
        }

        const after =
            Math.floor(latest.getTime() / 1000) - 172800;

        const gmail = google.gmail({
            version: "v1",
            auth: oauth2Client
        });

        const response = await gmail.users.messages.list({
            userId: "me",
            q: 'from:no-reply@famapp.in {subject:"Your payment of" subject:"You received"} after:' + after,
            maxResults: 100
        });

        res.json({
            latestSavedTransaction: latest,
            matchingEmails: (response.data.messages || []).length,
            morePages: Boolean(response.data.nextPageToken)
        });

    } catch (error) {

        console.log(error.message);

        res.status(500).send("Sync preview failed");
    }
});

// AUTOMATIC GMAIL SYNCHRONIZATION

let syncInProgress = false;


async function syncTransactions(source) {
    await ensureFeatureSchema();
    // Cleanup is best-effort, even if Gmail authorization is unavailable.
    await notifyExpense.pruneTrash().catch(()=>console.error("Trash cleanup unavailable"));
    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const result = await client.query(
            "SELECT pg_try_advisory_xact_lock(7216543001::bigint) AS acquired"
        );

        if (!result.rows[0].acquired) {
            return { busy: true };
        }

        return await syncHealth.run(source, async () => {
            if (!configured()) throw configurationError();
            return syncTransactionsInner();
        });

    } finally {
        try {
            await client.query("ROLLBACK");
            client.release();
        } catch (error) {
            client.release(error);
        }
    }
}

async function syncTransactionsInner() {


    if (syncInProgress) {
        return { busy: true };
    }

    syncInProgress = true;

    try {

        const result = await pool.query(
            "SELECT GREATEST((SELECT MAX(COALESCE((original_import->>'occurred_at')::timestamptz, occurred_at)) FROM transactions WHERE entry_source='GMAIL'), (SELECT MAX(occurred_at) FROM deleted_transactions WHERE entry_source='GMAIL')) AS latest"
        );

        const latest = result.rows[0].latest;

        if (!latest) {
            throw new Error("Initial import required");
        }

        const after =
            Math.floor(latest.getTime() / 1000) - 172800;

        const gmail = google.gmail({
            version: "v1",
            auth: oauth2Client
        });

        const messages = [];

        let pageToken;

        do {

            const response = await gmail.users.messages.list({
                userId: "me",
                q: 'from:no-reply@famapp.in {subject:"Your payment of" subject:"You received"} after:' + after,
                maxResults: 100,
                pageToken: pageToken
            });

            messages.push(
                ...(response.data.messages || [])
            );

            pageToken = response.data.nextPageToken;

        } while (pageToken);

        const rules=await notifyExpense.categoryRules().catch(()=>new Map());
        let inserted = 0;
        let duplicates = 0;
        let skipped = 0;
        let alreadyProcessed = 0;

        for (let i = 0; i < messages.length; i++) {

            const existing = await pool.query(
                "SELECT 1 FROM processed_gmail_messages WHERE message_id = $1",
                [messages[i].id]
            );

            if (existing.rowCount > 0) {

                alreadyProcessed++;

                continue;
            }

            await new Promise(resolve =>
                setTimeout(resolve, 1000)
            );

            const email = await gmail.users.messages.get({
                userId: "me",
                id: messages[i].id,
                format: "full"
            });

            const plainPart = (
                email.data.payload.parts || []
            ).find(
                part => part.mimeType === "text/plain"
            );

            if (!plainPart || !plainPart.body?.data) {

                skipped++;

                continue;
            }

            const body = Buffer.from(
                plainPart.body.data,
                "base64url"
            ).toString("utf8");

            const text = body.replace(/\s+/g, " ").trim();

            const match = text.match(
                /successfully (paid|received) ₹([\d,.]+) (?:to|from) (.+?) at (.*?) IST, (.*?) with transaction ID ([\w-]+)/i
            );

            if (!match) {

                skipped++;

                continue;
            }

            let type = "DEBIT";

            if (match[1].toLowerCase() === "received") {
                type = "CREDIT";
            }

            const category=type==="DEBIT"?rules.get(normalizeMerchant(match[3])):null;
            const result = await pool.query(
                `INSERT INTO transactions (transaction_id, amount, person, occurred_at, type, status, reason${category?", category":""}) SELECT $1::text, $2::numeric, $3::text, ($4::timestamp AT TIME ZONE 'Asia/Kolkata'), $5::text, 'SUCCESS', NULL${category?", $6":""} WHERE NOT EXISTS (SELECT 1 FROM deleted_transactions WHERE transaction_id = $1::text) ON CONFLICT (transaction_id) DO NOTHING`,
                [
                    match[6],
                    Number(match[2].replace(/,/g, "")),
                    match[3],
                    match[5] + " " + match[4],
                    type,...(category?[category]:[])
                ]
            );

            if (result.rowCount === 1) {
                inserted++;
                if (type === "DEBIT") await notifyExpense();

            } else {

                duplicates++;
            }

            await pool.query(
                "INSERT INTO processed_gmail_messages (message_id) VALUES ($1) ON CONFLICT (message_id) DO NOTHING",
                [messages[i].id]
            );
        }

        return {
            emailsChecked: messages.length,
            inserted,
            duplicates,
            skipped,
            alreadyProcessed
        };

    } finally {

        syncInProgress = false;
    }
}

app.post("/sync", async (req, res) => {

    try {

        const result = await syncTransactions(req.syncSource);

        if (result.busy) {
            return res.status(409).json(result);
        }

        res.json(result);

    } catch (error) {

        const kind = classify(error);
        console.log("Gmail sync failed:", kind);
        res.status(kind === "temporary" ? 500 : 503).json({
            message: MESSAGES[kind], code: kind
        });
    }
});

app.get("/sync/health", async (req, res) => {
    try {
        res.json(await syncHealth.read());
    } catch {
        console.log("Gmail sync health unavailable");
        res.status(503).json({message: "Gmail sync health is temporarily unavailable."});
    }
});

// UPDATE TRANSACTION REASON

app.patch("/transactions/:id/reason", async (req, res) => {

    try {
        await ensureFeatureSchema();

        const id = req.params.id;

        const { reason } = req.body || {};

        if (
            typeof reason !== "string" ||
            !reason.trim()
        ) {
            return res.status(400).send("Enter a valid reason");
        }

        const result = await pool.query(
            "UPDATE transactions SET reason = $1, edit_version = edit_version + 1 WHERE transaction_id = $2 AND NOT hidden RETURNING transaction_id, reason",
            [reason.trim(), id]
        );

        if (result.rowCount === 0) {

            return res.status(404).send(
                "Transaction not found"
            );
        }

        res.json(result.rows[0]);

    } catch (error) {

        console.log(error.message);

        res.status(500).send("Failed to update reason");
    }
});

// UPDATE TRANSACTION CATEGORY

app.patch("/transactions/:id/category", async (req, res) => {

    const { id } = req.params;

    const { category } = req.body || {};

    const categories = [
        "Food",
        "Travel",
        "Shopping",
        "Education",
        "Health",
        "Bills",
        "Entertainment",
        "Other"
    ];

    if (!categories.includes(category)) {

        return res.status(400).json({
            message: "Invalid category"
        });
    }

    try {
        await ensureFeatureSchema();

        const result = await pool.query(
            "UPDATE transactions SET category = $1, edit_version = edit_version + 1 WHERE transaction_id = $2 AND type = 'DEBIT' AND NOT hidden RETURNING transaction_id, category",
            [category, id]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Expense not found"
            });
        }

        res.json(result.rows[0]);

    } catch (error) {

        console.log(error.message);

        res.status(500).json({
            message: "Failed to save category"
        });
    }
});

// SPLIT EXPENSE SUMMARY

function splitVersion(shares) {
    return crypto.createHash("sha256").update(JSON.stringify(
        shares.map(s=>[String(s.id),s.person,String(s.owed_amount)])
    )).digest("hex");
}

function splitSummary(
    totalPaise,
    shares,
    repaymentLocked,
    includeMeOverride
) {

    const friendsPaise = shares.reduce(
        (sum, share) =>
            sum + Math.round(Number(share.owed_amount) * 100),
        0
    );

    const ownPaise = totalPaise - friendsPaise;

    const exists = shares.length > 0;

    return {
        total: (totalPaise / 100).toFixed(2),
        yourShare: (ownPaise / 100).toFixed(2),
        includeMe: includeMeOverride ?? (!exists || ownPaise > 0),
        exists,
        canEdit: !repaymentLocked,
        version: splitVersion(shares),
        shares
    };
}

// GET SAVED EXPENSE SPLIT

app.get("/transactions/:id/shares", async (req, res) => {

    try {
        await ensureFeatureSchema();

        const result = await pool.query(
            "SELECT (t.amount * 100)::bigint AS paise, COALESCE( (SELECT jsonb_agg( jsonb_build_object( 'id', s.id::text, 'person', s.person, 'owed_amount', s.owed_amount::text ) ORDER BY s.id ) FROM expense_shares s WHERE s.transaction_id = t.transaction_id), '[]'::jsonb ) AS shares, EXISTS ( SELECT 1 FROM expense_shares s JOIN settlements p ON lower(btrim(p.person)) = lower(btrim(s.person)) WHERE s.transaction_id = t.transaction_id ) AS repayment_locked FROM transactions t WHERE t.transaction_id = $1 AND t.type = 'DEBIT' AND NOT t.hidden",
            [req.params.id]
        );

        if (!result.rows.length) {

            return res.status(404).json({
                message: "Expense not found"
            });
        }

        const row = result.rows[0];

        res.json(
            splitSummary(
                Number(row.paise),
                row.shares,
                row.repayment_locked
            )
        );

    } catch (error) {

        console.log(error.message);

        res.status(500).json({
            message: "Failed to load expense split"
        });
    }
});

// CREATE OR EDIT EXPENSE SPLIT

app.post("/transactions/:id/shares", async (req, res) => {

    const id = req.params.id;

    const {
        friends: suppliedNames,
        includeMe = true,
        edit = false,
        version
    } = req.body || {};

    if (
        !Array.isArray(suppliedNames) ||
        suppliedNames.length < 1 ||
        suppliedNames.length > 50 ||
        typeof includeMe !== "boolean" ||
        typeof edit !== "boolean" ||
        suppliedNames.some(name => typeof name !== "string")
    ) {

        return res.status(400).json({
            message: "Enter 1-50 valid friend names"
        });
    }

    const friends = suppliedNames.map(name => name.trim());

    if (
        friends.some(name =>
            !name ||
            name.length > 120 ||
            name.includes(",")
        ) ||
        new Set(
            friends.map(name => name.toLowerCase())
        ).size !== friends.length
    ) {

        return res.status(400).json({
            message: "Enter unique, valid friend names"
        });
    }

    let client;

    try {
        await ensureFeatureSchema();

        client = await pool.connect();

        await client.query("BEGIN");

        const expense = await client.query(
            "SELECT (amount * 100)::bigint AS paise FROM transactions WHERE transaction_id = $1 AND type = 'DEBIT' AND NOT hidden FOR UPDATE",
            [id]
        );

        if (!expense.rows.length) {

            await client.query("ROLLBACK");

            return res.status(404).json({
                message: "Expense not found"
            });
        }

        const totalPaise = Number(expense.rows[0].paise);

        let allocation;
        try {
            allocation = splitAmounts(
                totalPaise,
                friends.length + Number(includeMe),
                req.body.method || "equal",
                req.body.allocations
            );
        } catch (e) {
            await client.query("ROLLBACK");
            return res.status(400).json({message: e.message});
        }
        const existing = await client.query(
            "SELECT id::text, person, owed_amount FROM expense_shares WHERE transaction_id = $1 ORDER BY id FOR UPDATE",
            [id]
        );

        const existingShares = existing.rows;

        const currentVersion = splitVersion(existingShares);

        if (existingShares.length && !edit) {

            await client.query("ROLLBACK");

            return res.status(409).json({
                message: "Expense is already split. Reopen it to edit."
            });
        }

        if (edit) {

            if (
                !existingShares.length ||
                version !== currentVersion
            ) {

                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This split changed. Reopen it before editing."
                });
            }

            await client.query(
                "LOCK TABLE settlements IN SHARE MODE"
            );

            const payments = await client.query(
                "SELECT 1 FROM settlements WHERE lower(btrim(person)) = ANY($1::text[]) LIMIT 1",
                [
                    existingShares.map(
                        share => share.person.trim().toLowerCase()
                    )
                ]
            );

            if (payments.rows.length) {

                await client.query("ROLLBACK");

                return res.status(409).json({
                    message: "This split is locked because a participant has recorded repayments."
                });
            }

            await client.query(
                "DELETE FROM expense_shares WHERE transaction_id = $1",
                [id]
            );
        }

        const shares = [];

        for (let i = 0; i < friends.length; i++) {

            const position =
                i + (includeMe ? 1 : 0);

            const paise = allocation[position];

            const result = await client.query(
                "INSERT INTO expense_shares (transaction_id, person, owed_amount) VALUES ($1, $2, $3) RETURNING id::text, transaction_id, person, owed_amount",
                [
                    id,
                    friends[i],
                    (paise / 100).toFixed(2)
                ]
            );

            shares.push(result.rows[0]);
        }

        await client.query("COMMIT");

        res.status(edit ? 200 : 201).json(
            splitSummary(
                totalPaise,
                shares,
                false,
                includeMe
            )
        );

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK").catch(() => {});
        }

        console.log(error.message);

        res.status(500).json({
            message: "Failed to save expense split"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});

// RECORD REPAYMENT

app.post("/settlements", async (req, res) => {

    const person = String(
        req.body?.person || ""
    ).trim();

    const amount = String(
        req.body?.amount || ""
    );

    const note = req.body?.note
        ? String(req.body.note).trim()
        : null;

    if (!person) {

        return res.status(400).json({
            message: "Person is required"
        });
    }

    if (
        !/^\d{1,12}(\.\d{1,2})?$/.test(amount) ||
        Number(amount) <= 0
    ) {

        return res.status(400).json({
            message: "Invalid amount"
        });
    }

    try {

        const result = await pool.query(
            "INSERT INTO settlements (person, amount, note) VALUES ($1, $2::numeric, $3) RETURNING id, person, amount, note, occurred_at",
            [person, amount, note]
        );

        res.status(201).json(result.rows[0]);

    } catch (error) {

        console.log(error.message);

        res.status(500).json({
            message: "Failed to save settlement"
        });
    }
});

// DELETE REPAYMENT

app.delete("/settlements/:id", async (req, res) => {

    try {

        const result = await pool.query(
            "DELETE FROM settlements WHERE id = $1 RETURNING id",
            [req.params.id]
        );

        if (result.rowCount === 0) {

            return res.status(404).json({
                message: "Not found"
            });
        }

        res.json({
            deleted: result.rows[0].id
        });

    } catch (error) {

        console.log(error.message);

        res.status(500).json({
            message: "Failed to delete settlement"
        });
    }
});

// ============================================
// MONTHLY CATEGORY BUDGETS
// ============================================

const budgetCategories = [
    "Food",
    "Travel",
    "Shopping",
    "Education",
    "Health",
    "Bills",
    "Entertainment",
    "Other"
];

function validBudgetMonth(month) {

    return (
        typeof month === "string" &&
        /^\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
        !month.startsWith("0000")
    );
}

// GET BUDGETS AND CURRENT SPENDING

app.get("/budgets", async (req, res) => {

    const month = req.query.month;

    if (!validBudgetMonth(month)) {

        return res.status(400).json({
            message: "Use month in YYYY-MM format"
        });
    }

    try {

        const result = await pool.query(

            "WITH spending AS (" +

            " SELECT category, SUM(GREATEST(amount-COALESCE((SELECT SUM(owed_amount) FROM expense_shares s WHERE s.transaction_id=transactions.transaction_id),0),0)) AS spent FROM transactions" +

            " WHERE type = 'DEBIT'" +

            " AND occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Kolkata')" +

            " AND occurred_at < (($1::date + INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata')" +

            " GROUP BY category" +

            ") SELECT c.category, b.budget_limit::text AS budget_limit," +

            " COALESCE(s.spent, 0)::text AS spent," +

            " (b.budget_limit - COALESCE(s.spent, 0))::text AS remaining" +

            " FROM unnest($2::text[]) WITH ORDINALITY AS c(category, position)" +

            " LEFT JOIN monthly_budgets b ON b.category = c.category AND b.budget_month = $1::date" +

            " LEFT JOIN spending s ON s.category = c.category" +

            " ORDER BY c.position",

            [
                month + "-01",
                budgetCategories
            ]
        );

        res.json({
            month,
            budgets: result.rows
        });

    } catch (error) {

        console.log(
            "Budget load failed:",
            error.message
        );

        res.status(500).json({
            message: "Failed to load budgets"
        });
    }
});

// CREATE OR UPDATE MONTHLY BUDGET

app.put("/budgets", async (req, res) => {

    const {
        month,
        category,
        budgetLimit
    } = req.body || {};

    const amount =
        typeof budgetLimit === "string" ||
        typeof budgetLimit === "number"
            ? String(budgetLimit).trim()
            : "";

    if (
        !validBudgetMonth(month) ||
        !budgetCategories.includes(category)
    ) {

        return res.status(400).json({
            message: "Invalid budget month or category"
        });
    }

    if (
        !/^\d{1,12}(\.\d{1,2})?$/.test(amount) ||
        Number(amount) <= 0
    ) {

        return res.status(400).json({
            message: "Enter a positive limit with at most 2 decimal places"
        });
    }

    try {

        const result = await pool.query(

            "INSERT INTO monthly_budgets (budget_month, category, budget_limit)" +

            " VALUES ($1::date, $2, $3::numeric)" +

            " ON CONFLICT (budget_month, category)" +

            " DO UPDATE SET budget_limit = EXCLUDED.budget_limit" +

            " RETURNING category, budget_limit::text",

            [
                month + "-01",
                category,
                amount
            ]
        );

        res.json({
            month,
            ...result.rows[0]
        });

    } catch (error) {

        console.log(
            "Budget save failed:",
            error.message
        );

        res.status(500).json({
            message: "Failed to save budget"
        });
    }
});

// REMOVE MONTHLY BUDGET

app.delete("/budgets", async (req, res) => {

    const {
        month,
        category
    } = req.query;

    if (
        !validBudgetMonth(month) ||
        !budgetCategories.includes(category)
    ) {

        return res.status(400).json({
            message: "Invalid budget month or category"
        });
    }

    try {

        await pool.query(
            "DELETE FROM monthly_budgets WHERE budget_month = $1::date AND category = $2",
            [
                month + "-01",
                category
            ]
        );

        res.json({
            month,
            category,
            deleted: true
        });

    } catch (error) {

        console.log(
            "Budget remove failed:",
            error.message
        );

        res.status(500).json({
            message: "Failed to remove budget"
        });
    }
});


const notifyExpense = require("./finalFeatures")(app, pool);
const ensureFeatureSchema = notifyExpense.ensureSchema;
const syncHealth = createSyncHealth(pool, notifyExpense.notifySyncFailure);

module.exports = app;
