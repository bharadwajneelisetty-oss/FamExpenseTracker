module.exports = function installFeatures(app, pool) {

    // Retry a failed cold-start migration instead of caching a rejected promise.
    let schemaPromise;
    function ensureSchema() {
        if (!schemaPromise) schemaPromise = pool.query(`
        ALTER TABLE transactions
        ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS entry_source TEXT NOT NULL DEFAULT 'GMAIL'
            CHECK (entry_source IN ('GMAIL','CASH')),
        ADD COLUMN IF NOT EXISTS original_import JSONB,
        ADD COLUMN IF NOT EXISTS edit_version INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE IF NOT EXISTS deleted_transactions (
            transaction_id TEXT PRIMARY KEY,
            occurred_at TIMESTAMPTZ NOT NULL
        );

        ALTER TABLE deleted_transactions
        ADD COLUMN IF NOT EXISTS entry_source TEXT NOT NULL DEFAULT 'GMAIL'
            CHECK (entry_source IN ('GMAIL','CASH'));

        CREATE TABLE IF NOT EXISTS hidden_vault (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            salt TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            failed_attempts INTEGER NOT NULL DEFAULT 0,
            locked_until TIMESTAMPTZ
        );

        ALTER TABLE hidden_vault
        ADD COLUMN IF NOT EXISTS recovery_hash TEXT,
        ADD COLUMN IF NOT EXISTS pin_only BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS recovery_failed_attempts INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS recovery_locked_until TIMESTAMPTZ;

        ALTER TABLE settlements
        ADD COLUMN IF NOT EXISTS source_transaction_id
        TEXT REFERENCES transactions(transaction_id);

        CREATE UNIQUE INDEX IF NOT EXISTS settlements_source_unique
        ON settlements(source_transaction_id);

        CREATE TABLE IF NOT EXISTS push_device (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            token TEXT NOT NULL
        );
        `).catch(e => {
            schemaPromise = undefined;
            console.error("Feature migration failed:", e.message);
            throw e;
        });
        return schemaPromise;
    }

    const candidateSQL = `
        WITH friends AS (
            SELECT s.person,
                   SUM(s.owed_amount) AS owed,
                   MIN(t.occurred_at) AS first_expense
            FROM expense_shares s
            JOIN transactions t USING(transaction_id)
            GROUP BY s.person
        ), unique_friends AS (
            SELECT lower(btrim(person)) AS normalized
            FROM friends
            GROUP BY 1
            HAVING COUNT(*) = 1
        )
        SELECT t.transaction_id,
               t.person AS sender,
               t.entry_source,
               t.amount::text,
               t.occurred_at,
               f.person,
               (f.owed - COALESCE(p.repaid,0))::text AS balance,
               p.manual
        FROM transactions t
        JOIN friends f
          ON lower(btrim(f.person)) = lower(btrim(t.person))
        JOIN unique_friends u
          ON u.normalized = lower(btrim(f.person))
        CROSS JOIN LATERAL (
            SELECT SUM(amount) AS repaid,
                COALESCE(
                    jsonb_agg(
                        jsonb_build_object(
                            'id', id::text,
                            'occurred_at', occurred_at
                        ) ORDER BY occurred_at DESC
                    )
                    FILTER (
                        WHERE source_transaction_id IS NULL
                        AND amount = t.amount
                    ),
                    '[]'::jsonb
                ) AS manual
            FROM settlements
            WHERE person = f.person
        ) p
        WHERE t.type = 'CREDIT'
          AND NOT t.hidden
          AND t.status = 'SUCCESS'
          AND t.amount > 0
          AND t.occurred_at >= f.first_expense
          AND NOT EXISTS (
              SELECT 1 FROM settlements
              WHERE source_transaction_id = t.transaction_id
          )
          AND ($1::text IS NULL OR t.transaction_id = $1)
          AND (
              t.amount <= f.owed - COALESCE(p.repaid,0)
              OR jsonb_array_length(p.manual) > 0
          )
        ORDER BY t.occurred_at DESC
        LIMIT 100
    `;

    const fail = (res, e) => {
        console.error("Feature request failed:", e.message);
        res.status(500).json({
            message: "Feature request failed. Check backend terminal."
        });
    };

    // Isolate this migration from transaction login and Gmail imports.
    let friendSchemaPromise;
    function ensureFriendSchema() {
        if (!friendSchemaPromise) {
            friendSchemaPromise = (async()=>{
                // Avoid running DDL and waiting on the migration lock on each Vercel cold start.
                const check = await pool.query("SELECT to_regclass('friend_archive') IS NOT NULL AS ready");
                if (check.rows[0].ready) return;
                const client = await pool.connect();
                try {
                    await client.query("BEGIN");
                    await boundFriendTransaction(client);
                    await client.query("SELECT pg_advisory_xact_lock(7216543003::bigint)");
                    await client.query(`CREATE TABLE IF NOT EXISTS friend_archive (
                        person TEXT PRIMARY KEY,
                        owed NUMERIC NOT NULL,
                        repaid NUMERIC NOT NULL
                    )`);
                    await client.query("COMMIT");
                } catch(e) {
                    await client.query("ROLLBACK").catch(()=>{});
                    throw e;
                } finally { client.release(); }
            })().catch(e=>{friendSchemaPromise=undefined;throw e;});
        }
        return friendSchemaPromise;
    }

    // A removed friend is a reversible list preference, never a ledger deletion.
    // The totals snapshot means a friend reappears automatically if activity changes.
    const friendBalanceSQL = `
        WITH owed AS (
            SELECT person, SUM(owed_amount) AS total_owed
            FROM expense_shares GROUP BY person
        ), repaid AS (
            SELECT person, SUM(amount) AS total_repaid
            FROM settlements GROUP BY person
        ), balances AS (
            SELECT COALESCE(o.person,r.person) AS person,
                   COALESCE(o.total_owed,0) AS owed,
                   COALESCE(r.total_repaid,0) AS repaid,
                   COALESCE(o.total_owed,0)-COALESCE(r.total_repaid,0) AS balance
            FROM owed o FULL OUTER JOIN repaid r ON r.person=o.person
        )
        SELECT b.*, (b.balance=0) AS settled,
               COALESCE(b.balance=0 AND a.owed=b.owed AND a.repaid=b.repaid,FALSE) AS archived
        FROM balances b LEFT JOIN friend_archive a ON a.person=b.person
    `;

    app.get("/friends", async (req,res) => {
        try {
            await ensureFriendSchema();
            const result = await pool.query(friendBalanceSQL +
                " ORDER BY b.person");
            res.json({friends:result.rows.filter(row=>!row.archived).map(row=>row.person)});
        } catch(e) { fail(res,e); }
    });

    app.get("/balances", async (req,res) => {
        try {
            await ensureFriendSchema();
            const result = await pool.query(friendBalanceSQL +
                " ORDER BY b.balance DESC, b.person");
            res.json({balances:result.rows});
        } catch(e) { fail(res,e); }
    });

    function friendError(status,message) {
        const error = new Error(message);
        error.friendStatus = status;
        return error;
    }

    async function boundFriendTransaction(client) {
        // Transaction-local limits do not affect Gmail sync or other pooled connections.
        await client.query("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '6s'");
    }
    function friendFailure(res,e) {
        if (e.friendStatus) return res.status(e.friendStatus).json({message:e.message});
        if (e.code==="55P03" || e.code==="40P01" || e.code==="57014")
            return res.status(409).json({message:"The database is busy. Refresh the list, then try again."});
        if (e.code==="22003" || e.code==="22001")
            return res.status(400).json({message:"That value is too large for the ledger."});
        return fail(res,e);
    }

    // Keep rename and archive atomic relative to split and settlement writes.
    // NOWAIT avoids a lock cycle with a concurrent split/repayment transaction.
    async function friendMutation(req,res,work) {
        const person = req.body?.person;
        if (typeof person !== "string" || !person.trim() || person.length > 120)
            return res.status(400).json({message:"Choose a valid friend."});
        let client;
        try {
            await ensureFriendSchema();
            client = await pool.connect();
            await client.query("BEGIN");
            await boundFriendTransaction(client);
            await client.query("LOCK TABLE expense_shares, settlements, friend_archive IN EXCLUSIVE MODE NOWAIT");
            const current = (await client.query(friendBalanceSQL +
                " WHERE b.person=$1",[person])).rows[0];
            const result = await work(client,current,person);
            await client.query("COMMIT");
            res.json(result);
        } catch(e) {
            if (client) await client.query("ROLLBACK").catch(()=>{});
            friendFailure(res,e);
        } finally {
            if (client) client.release();
        }
    }

    app.patch("/friends", (req,res) => {
        const newName = typeof req.body?.name==="string" ? req.body.name.trim() : "";
        if (!newName || newName.length>120 || newName.includes(",") || /[\x00-\x1f\x7f]/.test(newName))
            return res.status(400).json({message:"Enter a name of 1–120 characters without commas."});
        return friendMutation(req,res,async(client,current,person)=>{
            if (!current) throw friendError(404,"Friend no longer exists. Refresh the list.");
            if (newName===person) return {person,newName,renamed:false};
            const collision = await client.query(friendBalanceSQL +
                " WHERE lower(btrim(b.person))=lower(btrim($2)) AND b.person<>$1 LIMIT 1",
                [person,newName]);
            if (collision.rows.length)
                throw friendError(409,"A friend already uses that name. Choose a different name to avoid merging balances.");

            await client.query("UPDATE expense_shares SET person=$2 WHERE person=$1",[person,newName]);
            await client.query("UPDATE settlements SET person=$2 WHERE person=$1",[person,newName]);
            // Move only list metadata; receipts and matched transaction IDs are unchanged.
            await client.query(`
                INSERT INTO friend_archive(person,owed,repaid)
                SELECT $2,owed,repaid FROM friend_archive WHERE person=$1
                ON CONFLICT(person) DO UPDATE SET owed=EXCLUDED.owed,repaid=EXCLUDED.repaid
            `,[person,newName]);
            await client.query("DELETE FROM friend_archive WHERE person=$1",[person]);
            // An orphaned archive under the new name must not conceal an active friend.
            if (!current.archived)
                await client.query("DELETE FROM friend_archive WHERE person=$1",[newName]);
            return {person,newName,renamed:true};
        });
    });

    app.delete("/friends", (req,res) => friendMutation(req,res,async(client,current,person)=>{
        if (!current) throw friendError(404,"Friend no longer exists. Refresh the list.");
        if (!current.settled)
            throw friendError(409,"Only friends with a zero balance can be removed. Settle the balance first.");
        await client.query(`
            INSERT INTO friend_archive(person,owed,repaid)
            VALUES($1,$2::numeric,$3::numeric)
            ON CONFLICT(person) DO UPDATE SET owed=EXCLUDED.owed,repaid=EXCLUDED.repaid
        `,[person,current.owed,current.repaid]);
        return {person,archived:true};
    }));

    // Restore is only a list preference. No balance aggregation, ledger-wide
    // locks, or financial updates are required; deleting a missing marker is safe.
    app.post("/friends/restore", async (req,res) => {
        const person=req.body?.person;
        if (typeof person!=="string" || !person.trim() || person.length>120)
            return res.status(400).json({message:"Choose a valid friend."});
        const started=Date.now();
        let client;
        try {
            await ensureFriendSchema();
            client=await pool.connect();
            await client.query("BEGIN");
            await boundFriendTransaction(client);
            await client.query("DELETE FROM friend_archive WHERE person=$1",[person]);
            await client.query("COMMIT");
            res.json({person,archived:false});
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            friendFailure(res,e);
        } finally {
            if(client)client.release();
            console.log("Friend restore duration ms:",Date.now()-started);
        }
    });

    // The aggregate repaid amount is derived from these individual records.
    // Do not expose details of repayments linked to PIN-protected hidden credits.
    app.get("/settlements", async (req,res) => {
        const person=req.query?.person;
        if (typeof person!=="string" || !person.trim() || person.length>120)
            return res.status(400).json({message:"Choose a valid friend."});
        try {
            await ensureSchema();
            const result=await pool.query(
                `SELECT p.id::text,p.person,p.amount::text,p.note,p.occurred_at,
                        p.source_transaction_id,t.entry_source
                   FROM settlements p LEFT JOIN transactions t
                     ON t.transaction_id=p.source_transaction_id
                  WHERE p.person=$1 AND (p.source_transaction_id IS NULL
                      OR (t.transaction_id IS NOT NULL AND NOT t.hidden))
                  ORDER BY p.occurred_at DESC,p.id DESC`,[person]
            );
            res.json({repayments:result.rows});
        } catch(e) { friendFailure(res,e); }
    });

    const validRepaymentAmount=value=>typeof value==="string" &&
        /^\d{1,12}(\.\d{1,2})?$/.test(value) && Number(value)>0;
    const repaymentRowSQL="SELECT id::text,person,amount::text,source_transaction_id FROM settlements WHERE id=$1";
    app.patch("/settlements/:id", async (req,res) => {
        const id=req.params.id;
        const {amount,expectedAmount,person,expectedSource}=req.body||{};
        if (!/^\d{1,19}$/.test(id) || !validRepaymentAmount(amount) ||
            !validRepaymentAmount(expectedAmount) ||
            typeof person!=="string" || !person.trim() || person.length>120 ||
            !(expectedSource===null || typeof expectedSource==="string" && expectedSource.length>0 && expectedSource.length<=500))
            return res.status(400).json({message:"Enter a valid repayment amount, up to two decimal places."});
        let client;
        try {
            await ensureSchema();
            client=await pool.connect();
            await client.query("BEGIN");
            await boundFriendTransaction(client);

            // Repayment matching and transaction deletion lock the incoming
            // transaction first. Preserve that order and re-read the repayment
            // after taking locks so a concurrent rename/link cannot be overwritten.
            const initial=(await client.query(repaymentRowSQL,[id])).rows[0];
            if (!initial) throw friendError(404,"Repayment no longer exists. Refresh the list.");
            if (initial.person!==person || Number(initial.amount)!==Number(expectedAmount) ||
                initial.source_transaction_id!==expectedSource)
                throw friendError(409,"Repayment changed. Reopen it before editing.");
            let credit;
            if (initial.source_transaction_id!==null) {
                credit=(await client.query(
                    "SELECT transaction_id,type,amount::text,hidden FROM transactions WHERE transaction_id=$1 FOR UPDATE NOWAIT",
                    [initial.source_transaction_id])).rows[0];
                if (!credit || credit.hidden)
                    throw friendError(404,"Linked payment is unavailable. Restore hidden payments before editing.");
                if (credit.type!=="CREDIT" || Number(credit.amount)!==Number(initial.amount))
                    throw friendError(409,"This repayment does not match its linked credit. Review the original records first.");
            }
            // Lock financial writers only while validating and saving the correction.
            // NOWAIT avoids indefinite waits or lock cycles with split/match operations.
            await client.query("LOCK TABLE expense_shares IN SHARE MODE NOWAIT");
            await client.query("LOCK TABLE settlements IN SHARE ROW EXCLUSIVE MODE NOWAIT");
            const current=(await client.query(repaymentRowSQL+" FOR UPDATE",[id])).rows[0];
            if (!current || current.person!==person || Number(current.amount)!==Number(expectedAmount) ||
                current.source_transaction_id!==expectedSource)
                throw friendError(409,"Repayment changed. Reopen it before editing.");

            // Corrections must not create or increase an overpayment. An existing
            // overpayment can still be corrected downwards.
            const limit=(await client.query(
                `SELECT GREATEST($2::numeric,$2::numeric+
                    COALESCE((SELECT SUM(owed_amount) FROM expense_shares WHERE person=$1),0)-
                    COALESCE((SELECT SUM(amount) FROM settlements WHERE person=$1),0))::text AS max_amount`,
                [person,current.amount])).rows[0];
            if (Number(amount)>Number(limit.max_amount))
                throw friendError(400,"Corrected repayment exceeds the amount owed (maximum ₹"+limit.max_amount+").");

            if (credit && Number(amount)!==Number(current.amount)) {
                // Only this explicit correction flow can edit a linked credit.
                // Preserve the original imported amount/date and bump its edit
                // version exactly as the ordinary transaction editor does.
                const updated=await client.query(
                    `UPDATE transactions SET
                        original_import=CASE WHEN entry_source='GMAIL' AND original_import IS NULL
                            THEN jsonb_build_object('amount',amount::text,'person',person,'occurred_at',occurred_at,'type',type)
                            ELSE original_import END,
                        amount=$2::numeric,edit_version=edit_version+1
                      WHERE transaction_id=$1 AND type='CREDIT' AND NOT hidden RETURNING transaction_id`,
                    [credit.transaction_id,amount]);
                if (!updated.rowCount) throw friendError(409,"Linked transaction changed. Reopen the repayment.");
            }
            const updated=await client.query(
                "UPDATE settlements SET amount=$2::numeric WHERE id=$1 RETURNING id::text,person,amount::text",
                [id,amount]);
            if(!updated.rowCount)throw friendError(409,"Repayment changed. Reopen it before editing.");
            await client.query("COMMIT");
            res.json({...updated.rows[0],previousAmount:current.amount,linked:!!credit});
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            friendFailure(res,e);
        } finally {if(client)client.release();}
    });

    app.get("/repayment-matches", async (req, res) => {
        try {
            await ensureSchema();

            const result = await pool.query(
                candidateSQL, [null]
            );

            res.json({matches: result.rows});
        } catch (e) {
            fail(res, e);
        }
    });

    app.post("/repayment-matches", async (req, res) => {

        const {
            transactionId,
            person,
            settlementId
        } = req.body || {};

        if (typeof transactionId !== "string" ||
            typeof person !== "string")
            return res.status(400).json({
                message: "Invalid repayment"
            });

        let client;

        try {
            await ensureSchema();
            client = await pool.connect();
            await client.query("BEGIN");

            await client.query(
                "SELECT 1 FROM transactions WHERE transaction_id=$1 FOR UPDATE",
                [transactionId]
            );

            await client.query(
                "LOCK TABLE settlements IN SHARE ROW EXCLUSIVE MODE"
            );

            const row = (
                await client.query(candidateSQL, [transactionId])
            ).rows[0];

            if (!row || row.person !== person) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    message: "Match changed or already recorded. Refresh matches."
                });
            }

            let result;

            if (settlementId != null) {

                if (!row.manual.some(
                    p => p.id === String(settlementId)
                )) {
                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "Manual repayment no longer matches."
                    });
                }

                result = await client.query(
                    "UPDATE settlements SET source_transaction_id=$1 WHERE id=$2 RETURNING id",
                    [transactionId, settlementId]
                );

            } else {

                if (row.manual.length ||
                    Number(row.amount) > Number(row.balance)) {

                    await client.query("ROLLBACK");

                    return res.status(409).json({
                        message: "Review existing repayments to avoid counting them twice."
                    });
                }

                result = await client.query(
                    "INSERT INTO settlements(person,amount,note,occurred_at,source_transaction_id) VALUES($1,$2,'Matched credit',$3,$4) RETURNING id",
                    [
                        person,
                        row.amount,
                        row.occurred_at,
                        transactionId
                    ]
                );
            }

            await client.query("COMMIT");
            res.json({id: result.rows[0].id});

        } catch (e) {
            if (client)
                await client.query("ROLLBACK").catch(() => {});

            fail(res, e);
        } finally {
            if (client) client.release();
        }
    });

    const crypto = require("node:crypto");
    const scrypt = require("node:util").promisify(crypto.scrypt);
    const vaultLifetime = 5 * 60 * 1000;
    const validPin = pin => typeof pin === "string" && /^[0-9]{4,8}$/.test(pin);
    const pinHint = "Choose 4 to 8 digits. No letters or symbols needed.";
    const safeEqual = (a,b) => {
        const aa = Buffer.from(a,"hex"), bb = Buffer.from(b,"hex");
        return aa.length === 32 && bb.length === 32 && crypto.timingSafeEqual(aa,bb);
    };
    const recoveryDigest = code => crypto.createHash("sha256").update(code,"utf8").digest("hex");
    function newRecovery() {
        const code = crypto.randomBytes(16).toString("hex").toUpperCase();
        return {code, hash:recoveryDigest(code)};
    }
    const normalizeRecovery = value => typeof value === "string" && value.length <= 64
        ? value.replace(/[\s-]/g,"").toUpperCase() : "";
    const validCredential = value => typeof value === "string" && Buffer.byteLength(value,"utf8") <= 128;
    const deriveHash = (password, salt) => scrypt(password, salt, 32, {
        N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024
    });
    const signToken = (payload, hash) => crypto.createHmac("sha256", Buffer.from(hash,"hex"))
        .update(payload).digest("hex");
    function issueVaultToken(hash) {
        const expiresAt = Date.now() + vaultLifetime;
        const payload = "hidden-v1." + expiresAt + "." + crypto.randomBytes(16).toString("hex");
        return { token: payload + "." + signToken(payload, hash), expiresAt };
    }
    async function canOpenHidden(req, db = pool) {
        const token = req.get("x-hidden-token");
        if (typeof token !== "string" ||
            !/^hidden-v1\.\d{13}\.([a-f0-9]{32})\.([a-f0-9]{64})$/.test(token)) return false;
        const pieces = token.split(".");
        const expiresAt = Number(pieces[1]);
        if (expiresAt <= Date.now() || expiresAt > Date.now() + vaultLifetime) return false;
        const result = await db.query("SELECT password_hash FROM hidden_vault WHERE id=1");
        const hash = result.rows[0]?.password_hash;
        if (!hash) return false;
        const expected = Buffer.from(signToken(pieces.slice(0,3).join("."),hash),"hex");
        return crypto.timingSafeEqual(expected,Buffer.from(pieces[3],"hex"));
    }
    const hiddenSQL = "SELECT t.*, COALESCE(s.owed,0) AS friends_share, CASE WHEN t.type='DEBIT' THEN GREATEST(t.amount-COALESCE(s.owed,0),0) ELSE 0 END AS personal_amount FROM transactions t LEFT JOIN (SELECT transaction_id, SUM(owed_amount) AS owed FROM expense_shares GROUP BY transaction_id) s USING(transaction_id) WHERE t.hidden ORDER BY t.occurred_at DESC";
    app.get("/hidden/status", async (req,res) => {
        try {
            await ensureSchema();
            const row = (await pool.query("SELECT pin_only, recovery_hash IS NOT NULL AS recovery_configured FROM hidden_vault WHERE id=1")).rows[0];
            res.json({configured:!!row, pinOnly:row?.pin_only ?? true, recoveryConfigured:!!row?.recovery_configured});
        } catch(e) { fail(res,e); }
    });
    app.post("/hidden/setup", async (req,res) => {
        const password = req.body?.password;
        if (!validPin(password)) return res.status(400).json({message:pinHint});
        try {
            await ensureSchema();
            const prior = await pool.query("SELECT 1 FROM hidden_vault WHERE id=1");
            if (prior.rowCount) return res.status(409).json({message:"A PIN already exists. Reopen Hidden payments to unlock."});
            const salt = crypto.randomBytes(16).toString("hex");
            const hash = (await deriveHash(password,salt)).toString("hex");
            const recovery = newRecovery();
            const result = await pool.query("INSERT INTO hidden_vault(id,salt,password_hash,pin_only,recovery_hash) VALUES(1,$1,$2,true,$3) ON CONFLICT (id) DO NOTHING RETURNING id",[salt,hash,recovery.hash]);
            if (!result.rowCount) return res.status(409).json({message:"PIN already set. Reopen Hidden payments."});
            res.status(201).json({configured:true, recoveryCode:recovery.code});
        } catch(e) { fail(res,e); }
    });

    async function readLockedVault(client) {
        return (await client.query(
            "SELECT salt,password_hash,pin_only,recovery_hash,failed_attempts,locked_until,recovery_failed_attempts,recovery_locked_until,COALESCE(locked_until > now(),false) AS locked,COALESCE(recovery_locked_until > now(),false) AS recovery_locked FROM hidden_vault WHERE id=1 FOR UPDATE"
        )).rows[0];
    }
    async function failedPin(client,row,res) {
        const attempts = (row.locked_until ? 0 : Number(row.failed_attempts)) + 1;
        await client.query("UPDATE hidden_vault SET failed_attempts=$1, locked_until=CASE WHEN $1>=5 THEN now() + interval '5 minutes' ELSE NULL END WHERE id=1",[attempts]);
        await client.query("COMMIT");
        return res.status(attempts>=5?429:401).json({message:attempts>=5?"Too many failed attempts. Try again in 5 minutes.":"Incorrect hidden payments PIN."});
    }
    const rejectLock = res => res.status(429).json({message:"Too many failed attempts. Try again in 5 minutes."});
    async function replacePin(client,pin,recovery) {
        const salt = crypto.randomBytes(16).toString("hex");
        const hash = (await deriveHash(pin,salt)).toString("hex");
        await client.query("UPDATE hidden_vault SET salt=$1,password_hash=$2,pin_only=true,recovery_hash=$3,failed_attempts=0,locked_until=NULL,recovery_failed_attempts=0,recovery_locked_until=NULL WHERE id=1",[salt,hash,recovery.hash]);
    }
    app.post("/hidden/unlock", async (req,res) => {
        const password = req.body?.password;
        if (!validCredential(password)) return res.status(400).json({message:"Invalid PIN."});
        let client;
        try {
            await ensureSchema();
            client = await pool.connect();
            await client.query("BEGIN");
            const row = await readLockedVault(client);
            if (!row || row.locked) {
                await client.query("ROLLBACK");
                return row ? rejectLock(res) : res.status(409).json({message:"Set a hidden payments PIN first."});
            }
            if ((row.pin_only && !validPin(password)) ||
                !safeEqual((await deriveHash(password,row.salt)).toString("hex"),row.password_hash)) {
                return await failedPin(client,row,res);
            }
            await client.query("UPDATE hidden_vault SET failed_attempts=0,locked_until=NULL WHERE id=1");
            await client.query("COMMIT");
            res.json(issueVaultToken(row.password_hash));
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            fail(res,e);
        } finally { if(client)client.release(); }
    });
    // Changing the PIN requires the current credential, even from an unlocked screen.
    // Both changes and recovery rotate the salt (invalidating outstanding vault tokens)
    // and issue a replacement one-time recovery code.
    app.post("/hidden/change", async (req,res) => {
        const {currentPin,newPin} = req.body || {};
        if (!validPin(newPin) || !validCredential(currentPin)) return res.status(400).json({message:pinHint});
        let client;
        try {
            await ensureSchema();
            client = await pool.connect();
            await client.query("BEGIN");
            const row = await readLockedVault(client);
            if (!row || row.locked) {
                await client.query("ROLLBACK");
                return row ? rejectLock(res) : res.status(409).json({message:"Set a hidden payments PIN first."});
            }
            if ((row.pin_only && !validPin(currentPin)) ||
                !safeEqual((await deriveHash(currentPin,row.salt)).toString("hex"),row.password_hash)) {
                return await failedPin(client,row,res);
            }
            const recovery = newRecovery();
            await replacePin(client,newPin,recovery);
            await client.query("COMMIT");
            res.json({changed:true,recoveryCode:recovery.code});
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            fail(res,e);
        } finally { if(client)client.release(); }
    });
    app.post("/hidden/reset", async (req,res) => {
        const {recoveryCode,newPin} = req.body || {};
        const code = normalizeRecovery(recoveryCode);
        if (!validPin(newPin) || !/^[A-F0-9]{32}$/.test(code)) return res.status(400).json({message:"Enter your saved recovery code and a 4–8 digit PIN."});
        let client;
        try {
            await ensureSchema();
            client = await pool.connect();
            await client.query("BEGIN");
            const row = await readLockedVault(client);
            if (!row?.recovery_hash || row.recovery_locked) {
                await client.query("ROLLBACK");
                return row?.recovery_locked ? rejectLock(res) : res.status(409).json({message:"No recovery code is configured. If you remember your old password, use Change PIN first."});
            }
            if (!safeEqual(recoveryDigest(code),row.recovery_hash)) {
                const attempts = (row.recovery_locked_until ? 0 : Number(row.recovery_failed_attempts)) + 1;
                await client.query("UPDATE hidden_vault SET recovery_failed_attempts=$1,recovery_locked_until=CASE WHEN $1>=5 THEN now()+interval '5 minutes' ELSE NULL END WHERE id=1",[attempts]);
                await client.query("COMMIT");
                return res.status(attempts>=5?429:401).json({message:attempts>=5?"Too many failed attempts. Try again in 5 minutes.":"Incorrect recovery code."});
            }
            const recovery = newRecovery();
            await replacePin(client,newPin,recovery);
            await client.query("COMMIT");
            res.json({changed:true,recoveryCode:recovery.code});
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            fail(res,e);
        } finally { if(client)client.release(); }
    });
    app.get("/hidden/transactions", async (req,res) => {
        try {
            await ensureSchema();
            if (!await canOpenHidden(req)) return res.status(401).json({message:"Hidden payments are locked. Unlock again."});
            const result = await pool.query(hiddenSQL);
            res.json({transactions:result.rows});
        } catch(e) { fail(res,e); }
    });

    // Hidden transactions remain part of spending, budgets and friend balances.
    app.patch("/transactions/:id/visibility", async (req, res) => {
        const {hidden} = req.body || {};
        if (typeof hidden !== "boolean") {
            return res.status(400).json({message: "hidden must be true or false"});
        }
        try {
            await ensureSchema();
            if (!hidden && !await canOpenHidden(req)) {
                return res.status(401).json({message:"Unlock Hidden payments before restoring a transaction."});
            }
            const result = await pool.query(
                "UPDATE transactions SET hidden=$1 WHERE transaction_id=$2 AND hidden <> $1 RETURNING transaction_id, hidden",
                [hidden, req.params.id]
            );
            if (!result.rowCount) {
                return res.status(404).json({message: "Transaction not found or visibility already changed"});
            }
            res.json(result.rows[0]);
        } catch (e) {
            fail(res, e);
        }
    });

    // Manual cash is a first-class ledger row, not a fake Gmail import.
    // The UI supplies a retry ID (not a credential); all routes still require the main key.
    const cashIdPattern = /^cash-[a-z0-9]{16,80}$/;
    const entryCategories = new Set(["Food","Travel","Shopping","Education","Health","Bills","Entertainment","Other"]);
    function parseEntry(body, creating) {
        const {type,amount,person,occurredAt,category,reason} = body || {};
        if (!["DEBIT","CREDIT"].includes(type)) throw Error("Choose expense or received.");
        if (typeof amount !== "string" || !/^\d{1,12}(\.\d{1,2})?$/.test(amount) || Number(amount)<=0)
            throw Error("Enter a positive amount with at most two decimal places.");
        if (typeof person !== "string" || !person.trim() || person.trim().length>200 || /[\u0000-\u001f\u007f]/.test(person))
            throw Error("Enter a valid recipient or sender (up to 200 characters).");
        if (typeof occurredAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(occurredAt))
            throw Error("Enter a valid payment date and time.");
        const date = new Date(occurredAt);
        if (!Number.isFinite(date.getTime()) || date.toISOString()!==occurredAt ||
            date.getUTCFullYear()<1900 || date.getTime()>Date.now()+300000)
            throw Error("Enter a real payment date and time that is not in the future.");
        if (category !== null && !entryCategories.has(category) ||
            type==="CREDIT" && category!==null || creating && type==="DEBIT" && category===null)
            throw Error("Choose a valid expense category.");
        if (typeof reason !== "string" || reason.length>1000 || reason.includes("\u0000"))
            throw Error("Notes must be no more than 1000 characters.");
        return {type,amount:Number(amount).toFixed(2),person:person.trim(),occurredAt,category,reason:reason.trim()||null};
    }
    function sameCore(row,entry) {
        return row.type===entry.type && Number(row.amount)===Number(entry.amount) &&
            String(row.person).trim()===entry.person && new Date(row.occurred_at).toISOString()===entry.occurredAt;
    }
    async function lockCashId(client,id) {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))",[id]);
    }
    function entryError(res,e) {
        if (e.code==="22003" || e.code==="22001") return res.status(400).json({message:"A value is too large for the ledger."});
        console.error("Ledger write failed:", typeof e.code==="string"&&/^[A-Z0-9]{5}$/.test(e.code)?e.code:"unknown");
        return res.status(500).json({message:"Could not save the transaction. Refresh and try again."});
    }

    app.post("/transactions", async (req,res) => {
        const id=req.body?.id;
        if (typeof id!=="string" || !cashIdPattern.test(id))
            return res.status(400).json({message:"Invalid cash entry ID. Reopen the form."});
        let entry;
        try { entry=parseEntry(req.body,true); }
        catch(e) { return res.status(400).json({message:e.message}); }
        let client;
        try {
            await ensureSchema();
            client=await pool.connect();
            await client.query("BEGIN");
            await lockCashId(client,id);
            const deleted=await client.query("SELECT 1 FROM deleted_transactions WHERE transaction_id=$1",[id]);
            if (deleted.rowCount) {
                await client.query("ROLLBACK");
                return res.status(409).json({message:"This entry ID cannot be reused. Reopen the form."});
            }
            const existing=await client.query("SELECT * FROM transactions WHERE transaction_id=$1 FOR UPDATE",[id]);
            if (existing.rowCount) {
                const row=existing.rows[0];
                if (row.hidden || row.entry_source!=="CASH" || !sameCore(row,entry) ||
                    (entry.type==="DEBIT" && row.category!==entry.category) || (row.reason||null)!==entry.reason) {
                    await client.query("ROLLBACK");
                    return res.status(409).json({message:"This entry ID is already in use. Refresh before trying again."});
                }
                await client.query("COMMIT");
                return res.json({transaction_id:id,occurred_at:row.occurred_at,created:false});
            }
            const inserted=await client.query(
                `INSERT INTO transactions(transaction_id,amount,person,occurred_at,type,status,reason,entry_source,category)
                    VALUES($1,$2::numeric,$3,$4::timestamptz,$5,'SUCCESS',$6,'CASH',${entry.category===null?"DEFAULT":"$7"}) RETURNING transaction_id,occurred_at`,
                [id,entry.amount,entry.person,entry.occurredAt,entry.type,entry.reason,...(entry.category===null?[]:[entry.category])]
            );
            await client.query("COMMIT");
            res.status(201).json({...inserted.rows[0],created:true});
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            entryError(res,e);
        } finally { if(client)client.release(); }
    });

    app.patch("/transactions/:id", async (req,res) => {
        let entry;
        try { entry=parseEntry(req.body,false); }
        catch(e) { return res.status(400).json({message:e.message}); }
        const version=req.body?.version;
        if (!Number.isSafeInteger(version) || version<0)
            return res.status(400).json({message:"Reopen the transaction before editing."});
        let client;
        try {
            await ensureSchema();
            client=await pool.connect();
            await client.query("BEGIN");
            const id=req.params.id;
            const current=await client.query("SELECT * FROM transactions WHERE transaction_id=$1 AND NOT hidden FOR UPDATE",[id]);
            if (!current.rowCount) {
                await client.query("ROLLBACK");
                return res.status(404).json({message:"Transaction not found. Restore hidden entries before editing."});
            }
            const row=current.rows[0];
            if (row.edit_version!==version) {
                await client.query("ROLLBACK");
                return res.status(409).json({message:"This transaction changed. Refresh and reopen it."});
            }
            const coreChanged=!sameCore(row,entry);
            if (row.entry_source==="GMAIL" && row.type!==entry.type) {
                await client.query("ROLLBACK");
                return res.status(400).json({message:"The direction of an imported payment cannot be changed."});
            }
            if (coreChanged) {
                // Splits and repayment matching take the same transaction row lock.
                const linked=await client.query(
                    "SELECT (EXISTS (SELECT 1 FROM expense_shares WHERE transaction_id=$1) OR EXISTS (SELECT 1 FROM settlements WHERE source_transaction_id=$1)) AS locked",[id]
                );
                if (linked.rows[0].locked) {
                    await client.query("ROLLBACK");
                    return res.status(409).json({message:"This payment has a split or linked repayment. Only its category and notes can be edited."});
                }
            }
            const result=await client.query(
                `UPDATE transactions SET
                    original_import=CASE WHEN entry_source='GMAIL' AND $8::boolean AND original_import IS NULL
                        THEN jsonb_build_object('amount',amount::text,'person',person,'occurred_at',occurred_at,'type',type)
                        ELSE original_import END,
                    amount=CASE WHEN $8::boolean THEN $2::numeric ELSE amount END,
                    person=CASE WHEN $8::boolean THEN $3::text ELSE person END,
                    occurred_at=CASE WHEN $8::boolean THEN $4::timestamptz ELSE occurred_at END,
                    type=CASE WHEN $8::boolean THEN $5::text ELSE type END,
                    category=${entry.category===null?"DEFAULT":"$9"},reason=$6,edit_version=edit_version+1
                    WHERE transaction_id=$1 AND edit_version=$7 AND NOT hidden
                    RETURNING transaction_id,occurred_at,edit_version`,
                [id,entry.amount,entry.person,entry.occurredAt,entry.type,entry.reason,version,coreChanged,...(entry.category===null?[]:[entry.category])]
            );
            if (!result.rowCount) {
                await client.query("ROLLBACK");
                return res.status(409).json({message:"This transaction changed. Refresh and reopen it."});
            }
            await client.query("COMMIT");
            res.json(result.rows[0]);
        } catch(e) {
            if(client)await client.query("ROLLBACK").catch(()=>{});
            entryError(res,e);
        } finally {if(client)client.release();}
    });

    // Preserve a private snapshot for 30 days; keep the tombstone indefinitely to prevent re-imports.
    // Lock against Gmail sync, split editing and repayment recording.
    app.delete("/transactions/:id", async (req, res) => {
        const id = req.params.id;
        let client;
        try {
            await ensureSchema();
            await ensureUpgradeSchema();
            client = await pool.connect();
            await client.query("BEGIN");

            const syncLock = await client.query(
                "SELECT pg_try_advisory_xact_lock(7216543001::bigint) AS acquired"
            );
            if (!syncLock.rows[0].acquired) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    message: "Gmail is syncing. Please try deleting again shortly."
                });
            }

            if (cashIdPattern.test(id)) await lockCashId(client,id);
            const transaction = await client.query(
                "SELECT transaction_id, COALESCE((original_import->>'occurred_at')::timestamptz, occurred_at) AS occurred_at, hidden, entry_source FROM transactions WHERE transaction_id=$1 FOR UPDATE",
                [id]
            );
            if (!transaction.rowCount) {
                await client.query("ROLLBACK");
                return res.status(404).json({message: "Transaction not found"});
            }

            if (transaction.rows[0].hidden && !await canOpenHidden(req, client)) {
                await client.query("ROLLBACK");
                return res.status(401).json({message:"Unlock Hidden payments before deleting this transaction."});
            }

            await client.query("LOCK TABLE settlements IN SHARE MODE");
            const payments = await client.query(
                "SELECT 1 FROM settlements p WHERE p.source_transaction_id=$1 OR EXISTS (SELECT 1 FROM expense_shares s WHERE s.transaction_id=$1 AND lower(btrim(s.person))=lower(btrim(p.person))) LIMIT 1",
                [id]
            );
            if (payments.rowCount) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    message: "This transaction is linked to recorded repayments or a split with repayments. Hide it instead to preserve your balances."
                });
            }

            await client.query(
                "INSERT INTO deleted_transactions(transaction_id,occurred_at,entry_source) SELECT transaction_id,COALESCE((original_import->>'occurred_at')::timestamptz,occurred_at),entry_source FROM transactions WHERE transaction_id=$1 ON CONFLICT (transaction_id) DO NOTHING",
                [id]
            );
            await client.query(
                `INSERT INTO transaction_trash(transaction_id,snapshot,shares,hidden)
                    SELECT t.transaction_id,to_jsonb(t),COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM expense_shares s WHERE s.transaction_id=t.transaction_id),'[]'::jsonb),t.hidden
                    FROM transactions t WHERE t.transaction_id=$1`,[id]);
            await client.query(
                "DELETE FROM expense_shares WHERE transaction_id=$1", [id]
            );
            await client.query(
                "DELETE FROM transactions WHERE transaction_id=$1", [id]
            );
            await client.query("COMMIT");
            res.json({deleted: id});
        } catch (e) {
            if (client) await client.query("ROLLBACK").catch(() => {});
            fail(res, e);
        } finally {
            if (client) client.release();
        }
    });

    const tools = require("./dataTools");
    // Independent, retryable migration; skip DDL on warm or already migrated databases.
    let upgradePromise;
    function ensureUpgradeSchema(){
        if(!upgradePromise)upgradePromise=(async()=>{
            const ready=(await pool.query("SELECT to_regclass('transaction_trash') IS NOT NULL AND to_regclass('category_rules') IS NOT NULL AS ready")).rows[0]?.ready;
            if(ready)return;
            const client=await pool.connect();
            try{
                await client.query("BEGIN");
                await boundFriendTransaction(client);
                await client.query("SELECT pg_advisory_xact_lock(7216543004::bigint)");
                await client.query(`
                    CREATE TABLE IF NOT EXISTS transaction_trash (
                        transaction_id TEXT PRIMARY KEY,
                        snapshot JSONB NOT NULL, shares JSONB NOT NULL,
                        hidden BOOLEAN NOT NULL, deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
                    );
                    CREATE INDEX IF NOT EXISTS transaction_trash_expiry ON transaction_trash(deleted_at);
                    CREATE TABLE IF NOT EXISTS category_rules (
                        merchant_key TEXT PRIMARY KEY, merchant TEXT NOT NULL, category TEXT NOT NULL
                    );
                `);
                await client.query("COMMIT");
            }catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;}finally{client.release();}
        })().catch(e=>{upgradePromise=undefined;throw e;});
        return upgradePromise;
    }
    async function pruneTrash(){
        await ensureUpgradeSchema();
        await pool.query("DELETE FROM transaction_trash WHERE deleted_at <= now()-interval '30 days'");
    }
    async function categoryRules(){
        await ensureUpgradeSchema();
        const {rows}=await pool.query("SELECT merchant_key,category FROM category_rules");
        return new Map(rows.map(r=>[r.merchant_key,r.category]));
    }
    const privateFailure=(res,e)=>{console.error("Data tools failed:",e.code||"unknown");return res.status(500).json({message:"Could not complete the request. Please try again."});};

    // A normal export intentionally excludes hidden and deleted details, even with a vault token.
    app.get("/exports",async(req,res)=>{
        const month=req.query?.month,format=req.query?.format;
        if(!tools.validPeriod(month)||!["csv","xlsx"].includes(format))
            return res.status(400).json({message:"Choose a valid month and format."});
        try{
            await ensureSchema();
            const result=await pool.query(`
                SELECT t.transaction_id,to_char(t.occurred_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD HH24:MI:SS') AS date_ist,
                    t.type,t.entry_source,t.person,t.category,t.amount::text,t.reason,
                    COALESCE(s.owed,0)::text AS friends_share,
                    CASE WHEN t.type='DEBIT' THEN GREATEST(t.amount-COALESCE(s.owed,0),0) ELSE 0 END AS personal_amount
                FROM transactions t LEFT JOIN (SELECT transaction_id,SUM(owed_amount) AS owed FROM expense_shares GROUP BY transaction_id) s USING(transaction_id)
                WHERE NOT t.hidden AND ($1='all' OR to_char(t.occurred_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM')=$1)
                ORDER BY t.occurred_at DESC,t.transaction_id LIMIT 10001`,[month]);
            if(result.rows.length>10000)return res.status(413).json({message:"Choose a single month to export fewer records."});
            const report=tools.makeReport(result.rows,format,month);
            if(report.base64.length>3500000)return res.status(413).json({message:"This export is too large. Choose a shorter period."});
            res.json(report);
        }catch(e){privateFailure(res,e);}
    });

    app.get("/category-rules",async(req,res)=>{
        try{await ensureUpgradeSchema();res.json({rules:(await pool.query("SELECT merchant_key,merchant,category FROM category_rules ORDER BY merchant")).rows});}
        catch(e){privateFailure(res,e);}
    });
    app.put("/category-rules",async(req,res)=>{
        const {merchant,category}=req.body||{};
        if(!tools.validMerchant(merchant)||!tools.categories.has(category))return res.status(400).json({message:"Enter a recipient and choose a category."});
        try{
            await ensureUpgradeSchema();
            const result=await pool.query("INSERT INTO category_rules(merchant_key,merchant,category) VALUES($1,$2,$3) ON CONFLICT(merchant_key) DO UPDATE SET merchant=EXCLUDED.merchant,category=EXCLUDED.category RETURNING merchant_key,merchant,category",[tools.normalizeMerchant(merchant),merchant.trim(),category]);
            res.json(result.rows[0]);
        }catch(e){privateFailure(res,e);}
    });
    app.delete("/category-rules",async(req,res)=>{
        const merchant=req.body?.merchant;
        if(!tools.validMerchant(merchant))return res.status(400).json({message:"Choose a rule."});
        try{await ensureUpgradeSchema();await pool.query("DELETE FROM category_rules WHERE merchant_key=$1",[tools.normalizeMerchant(merchant)]);res.json({deleted:true});}
        catch(e){privateFailure(res,e);}
    });

    // Statement detail is filtered inside SQL. Full totals still include private rows,
    // consistent with the existing Friends summary.
    app.get("/friends/statement",async(req,res)=>{
        const person=req.query?.person;
        if(typeof person!=="string"||!person.trim()||person.length>120)return res.status(400).json({message:"Choose a valid friend."});
        try{
            await ensureSchema();
            const result=await pool.query(`
                WITH items AS (
                    SELECT 'split' AS kind,s.id::text AS id,t.occurred_at,s.owed_amount AS amount,
                           t.person AS description,t.reason AS note,t.entry_source,t.hidden
                    FROM expense_shares s JOIN transactions t USING(transaction_id) WHERE s.person=$1
                    UNION ALL
                    SELECT 'repayment',p.id::text,p.occurred_at,p.amount,
                           CASE WHEN p.source_transaction_id IS NULL THEN 'Manual repayment' ELSE 'Linked repayment' END,
                           p.note,t.entry_source,COALESCE(t.hidden,p.source_transaction_id IS NOT NULL)
                    FROM settlements p LEFT JOIN transactions t ON t.transaction_id=p.source_transaction_id WHERE p.person=$1
                )
                SELECT COALESCE(SUM(amount) FILTER(WHERE kind='split'),0)::text AS owed,
                       COALESCE(SUM(amount) FILTER(WHERE kind='repayment'),0)::text AS repaid,
                       COALESCE(SUM(CASE WHEN kind='split' THEN amount ELSE -amount END),0)::text AS balance,
                       COALESCE(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'occurred_at',occurred_at,'amount',amount::text,'description',description,'note',note,'entry_source',entry_source) ORDER BY occurred_at DESC,id DESC) FILTER(WHERE NOT hidden),'[]'::jsonb) AS items
                FROM items`,[person]);
            res.json(result.rows[0]);
        }catch(e){privateFailure(res,e);}
    });

    app.get("/trash",async(req,res)=>{
        const hidden=req.query?.hidden==="true";
        try{
            await ensureSchema();await ensureUpgradeSchema();
            if(hidden&&!await canOpenHidden(req))return res.status(401).json({message:"Unlock Hidden payments again."});
            const {rows}=await pool.query(`
                SELECT transaction_id,snapshot->>'person' AS person,snapshot->>'amount' AS amount,
                    snapshot->>'occurred_at' AS occurred_at,snapshot->>'entry_source' AS entry_source,
                    snapshot->>'type' AS type,deleted_at,deleted_at+interval '30 days' AS expires_at
                FROM transaction_trash WHERE hidden=$1 AND deleted_at>now()-interval '30 days' ORDER BY deleted_at DESC`,[hidden]);
            res.json({transactions:rows});
        }catch(e){privateFailure(res,e);}
    });
    app.post("/trash/:id/restore",async(req,res)=>{
        const id=req.params.id,hidden=req.body?.hidden===true;
        let client;
        try{
            await ensureSchema();await ensureUpgradeSchema();
            if(hidden&&!await canOpenHidden(req))return res.status(401).json({message:"Unlock Hidden payments again."});
            client=await pool.connect();await client.query("BEGIN");await boundFriendTransaction(client);
            const syncLock=await client.query("SELECT pg_try_advisory_xact_lock(7216543001::bigint) AS acquired");
            if(!syncLock.rows[0].acquired)throw friendError(409,"Gmail is syncing. Try restoring again shortly.");
            if(cashIdPattern.test(id))await lockCashId(client,id);
            const row=(await client.query("SELECT snapshot,shares FROM transaction_trash WHERE transaction_id=$1 AND hidden=$2 AND deleted_at>now()-interval '30 days' FOR UPDATE",[id,hidden])).rows[0];
            if(!row)throw friendError(404,"Deleted transaction is unavailable or expired.");
            if(hidden&&!await canOpenHidden(req,client))throw friendError(401,"Unlock Hidden payments again.");
            // Recover the actual record and original shares as one transaction.
            // Reject conflicts rather than overwrite an existing payment.
            await client.query("INSERT INTO transactions SELECT (jsonb_populate_record(NULL::transactions,jsonb_set(snapshot,'{edit_version}',to_jsonb(COALESCE((snapshot->>'edit_version')::int,0)+1)))).* FROM transaction_trash WHERE transaction_id=$1",[id]);
            await client.query("INSERT INTO expense_shares SELECT r.* FROM transaction_trash t CROSS JOIN LATERAL jsonb_populate_recordset(NULL::expense_shares,t.shares) r WHERE t.transaction_id=$1",[id]);
            await client.query("DELETE FROM transaction_trash WHERE transaction_id=$1",[id]);
            await client.query("DELETE FROM deleted_transactions WHERE transaction_id=$1",[id]);
            await client.query("COMMIT");res.json({restored:id,hidden});
        }catch(e){
            if(client)await client.query("ROLLBACK").catch(()=>{});
            if(e.code==="23505")return res.status(409).json({message:"A conflicting transaction exists. Refresh and retry."});
            friendFailure(res,e);
        }finally{if(client)client.release();}
    });

    app.put("/push-device", async (req, res) => {

        const token = req.body?.token;

        if (typeof token !== "string" ||
            !/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]{8,200}\]$/.test(token))
            return res.status(400).json({
                message: "Invalid Expo push token"
            });

        try {
            await ensureSchema();

            await pool.query(
                "INSERT INTO push_device(id,token) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET token=EXCLUDED.token",
                [token]
            );

            res.json({registered: true});

        } catch (e) {
            fail(res, e);
        }
    });

    app.delete("/push-device", async (req, res) => {
        try {
            await ensureSchema();

            await pool.query(
                "DELETE FROM push_device WHERE id=1"
            );

            res.json({registered: false});
        } catch (e) {
            fail(res, e);
        }
    });

    async function notifyDevice(title, body) {

        try {
            await ensureSchema();

            const row = (
                await pool.query(
                    "SELECT token FROM push_device WHERE id=1"
                )
            ).rows[0];

            if (!row) return false;

            const headers = {
                "Content-Type": "application/json"
            };

            if (process.env.EXPO_ACCESS_TOKEN)
                headers.Authorization =
                    "Bearer " + process.env.EXPO_ACCESS_TOKEN;

            const response = await fetch(
                "https://exp.host/--/api/v2/push/send",
                {
                    method: "POST",
                    headers,
                    signal: AbortSignal.timeout(10000),
                    body: JSON.stringify({
                        to: row.token,
                        title,
                        body,
                        channelId: "expenses",
                        sound: "default"
                    })
                }
            );

            const ticket = (await response.json()).data;

            if (!response.ok || ticket?.status !== "ok") {

                if (ticket?.details?.error === "DeviceNotRegistered")
                    await pool.query(
                        "DELETE FROM push_device WHERE id=1 AND token=$1",
                        [row.token]
                    );

                console.log(
                    "Push could not be queued. Check Expo/FCM setup."
                );
                return false;
            }
            return true;

        } catch (e) {
            console.log("Push delivery attempt failed.");
            return false;
        }
    }

    function notifyExpense() {
        return notifyDevice("New expense", "Open FamExpenseTracker to review your payment.");
    }

    notifyExpense.notifySyncFailure = () => notifyDevice(
        "Gmail sync paused",
        "Open FamExpenseTracker Settings for Gmail reconnection instructions."
    );

    notifyExpense.ensureSchema = ensureSchema;
    notifyExpense.pruneTrash = pruneTrash;
    notifyExpense.categoryRules = categoryRules;
    Object.defineProperty(notifyExpense,"schema",{get:ensureSchema});
    return notifyExpense;
};
