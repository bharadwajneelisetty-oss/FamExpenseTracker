"use strict";

// Local Mac recovery helper. Never run this as a public API route.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { execFile, spawnSync } = require("node:child_process");

async function authorize(client, redirect) {
    const state = crypto.randomBytes(32).toString("hex");
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

    const code = await new Promise((resolve, reject) => {
        let done = false;
        let timer;
        const finish = (error, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            server.close();
            if (error) reject(error);
            else resolve(value);
        };
        const server = http.createServer((req, res) => {
            const url = new URL(req.url, redirect);
            if (url.pathname !== "/oauth2callback") {
                res.writeHead(404); return res.end();
            }
            if (url.searchParams.get("state") !== state) {
                res.writeHead(400); return res.end("Invalid OAuth state.");
            }
            const code = url.searchParams.get("code");
            if (!code) {
                res.writeHead(400); res.end("Authorization not granted. Return to Terminal.");
                return finish(new Error("Authorization was not granted."));
            }
            res.setHeader("Cache-Control", "no-store");
            res.end("Authorization received. Return to Terminal to verify your connection.");
            finish(null, code);
        });
        server.once("error", error => finish(error));
        server.listen(3000, "localhost", () => {
            const authUrl = client.generateAuthUrl({
                access_type: "offline", prompt: "consent",
                scope: ["https://www.googleapis.com/auth/gmail.readonly"], state,
                code_challenge: codeChallenge, code_challenge_method: "S256"
            });
            console.log("Opening Google authorization. Choose your own Personal mode account.");
            execFile("open", [authUrl], error => {
                if (error) finish(new Error("Could not open browser."));
            });
            timer = setTimeout(() => finish(new Error("Authorization timed out.")), 300000);
        });
    });

    const { tokens } = await client.getToken({ code, codeVerifier });
    if (!tokens.refresh_token) throw new Error("No refresh token received.");
    // Verify the fresh refresh token itself, not the temporary access token.
    client.setCredentials({ refresh_token: tokens.refresh_token });
    await client.getAccessToken();
    return tokens.refresh_token;
}

async function main() {
    const [file, flag, project, scope] = process.argv.slice(2);
    if (!file || (flag && (flag !== "--update-vercel" || !project || !scope)) ||
        (!flag && process.argv.length !== 3) || (flag && process.argv.length !== 6)) {
        console.log("Usage: node reauthorizeGmail.js /path/to/client_secret.json [--update-vercel PROJECT SCOPE]");
        process.exitCode = 1;
        return;
    }
    const { google } = require("googleapis");
    const credentials = JSON.parse(fs.readFileSync(file, "utf8")).web;
    if (!credentials?.client_id || !credentials.client_secret) {
        throw new Error("Use a downloaded Web application OAuth client JSON.");
    }
    if (flag) {
        const linked = JSON.parse(fs.readFileSync(".vercel/project.json", "utf8"));
        if (linked.projectName && linked.projectName !== project) {
            throw new Error("The linked Vercel project does not match the selected target.");
        }
        console.log("Target: " + scope + "/" + project + " (Production)");
    }

    const redirect = "http://localhost:3000/oauth2callback";
    const client = new google.auth.OAuth2(credentials.client_id, credentials.client_secret, redirect);
    const token = await authorize(client, redirect);
    await google.gmail({ version: "v1", auth: client }).users.getProfile({ userId: "me" });

    const backup = path.join(os.homedir(), "FamExpenseBackups");
    fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(backup, "gmail-refresh-token-" + Date.now() + ".txt");
    fs.writeFileSync(tokenPath, token, { mode: 0o600, flag: "wx" });
    console.log("Gmail refresh token verified and saved privately:", tokenPath);

    if (flag) {
        for (const [key, value] of Object.entries({
            GOOGLE_CLIENT_ID: credentials.client_id,
            GOOGLE_CLIENT_SECRET: credentials.client_secret,
            GOOGLE_REFRESH_TOKEN: token
        })) {
            console.log("Updating " + key);
            const result = spawnSync("npx", ["vercel@latest", "env", "update", key,
                "--environment", "production", "--project", project, "--scope", scope, "--yes"],
            { input: value, stdio: ["pipe", "inherit", "inherit"] });
            if (result.status !== 0) throw new Error("Vercel credential update failed: " + key);
        }
        console.log("Credentials updated. Redeploy with: npx vercel@latest deploy --prod");
    }
}

if (require.main === module) {
    main().catch(error => {
        // Never dump an OAuth request/response or a credential to logs.
        const safeCode = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
            ? " (" + error.code + ")" : "";
        console.error("Recovery did not complete" + safeCode + ". Check the OAuth client, localhost:3000, and Vercel target.");
        process.exitCode = 1;
    });
}
