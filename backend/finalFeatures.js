module.exports = function installFeatures(app, pool) {

    const schema = pool.query(`
        ALTER TABLE settlements
        ADD COLUMN IF NOT EXISTS source_transaction_id
        TEXT REFERENCES transactions(transaction_id);

        CREATE UNIQUE INDEX IF NOT EXISTS settlements_source_unique
        ON settlements(source_transaction_id);

        CREATE TABLE IF NOT EXISTS push_device (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            token TEXT NOT NULL
        );
    `);

    schema.catch(e =>
        console.error("Feature migration failed:", e.message)
    );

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

    app.get("/repayment-matches", async (req, res) => {
        try {
            await schema;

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
            await schema;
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

    app.put("/push-device", async (req, res) => {

        const token = req.body?.token;

        if (typeof token !== "string" ||
            !/^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]{8,200}\]$/.test(token))
            return res.status(400).json({
                message: "Invalid Expo push token"
            });

        try {
            await schema;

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
            await schema;

            await pool.query(
                "DELETE FROM push_device WHERE id=1"
            );

            res.json({registered: false});
        } catch (e) {
            fail(res, e);
        }
    });

    return async function notifyExpense() {

        try {
            await schema;

            const row = (
                await pool.query(
                    "SELECT token FROM push_device WHERE id=1"
                )
            ).rows[0];

            if (!row) return;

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
                        title: "New expense",
                        body: "Open FamExpenseTracker to review your payment.",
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
            }

        } catch (e) {
            console.log("Push delivery attempt failed.");
        }
    };
};
