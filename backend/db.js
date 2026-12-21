const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is missing");
}

const url = new URL(process.env.DATABASE_URL);

url.searchParams.set("sslmode", "verify-full");

const pool = new Pool({
    connectionString: url.toString(),
    max: 3,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 10000
});

module.exports = pool;
