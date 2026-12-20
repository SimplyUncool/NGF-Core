"use strict";

const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const connectionString = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL;
if (!connectionString) throw new Error("A Neon PostgreSQL connection string is required in DATABASE_URL (or NEON_DATABASE_URL).");

const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000
});

const configuredPath = process.env.SUPER_LEAGUE_DB_PATH;
const dataDir = path.resolve(configuredPath ? path.dirname(configuredPath) : __dirname);
const logicalDbPath = path.join(dataDir, "users.json");
process.env.SUPER_LEAGUE_DB_PATH = logicalDbPath;

const managedNames = new Set([
    "users.json",
    "users.json.bak",
    "levels.json",
    "invites.json",
    "tickets.json",
    "security.json",
    ".roblox-oauth-pending.json"
]);
const store = new Map();
const temporaryContents = new Map();
let writeQueue = Promise.resolve();

function persist(name, content) {
    writeQueue = writeQueue.then(() => pool.query(
        "INSERT INTO ngf_bot_state_files (name, content, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (name) DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()",
        [name, String(content)]
    )).catch(error => {
        console.error(`Neon persistence failed for ${name}:`, error.message);
    });
}

function logicalName(filePath) {
    if (typeof filePath !== "string") return null;
    const resolved = path.resolve(filePath);
    const relative = path.relative(dataDir, resolved);
    if (relative.includes(path.sep)) return null;
    if (managedNames.has(relative)) return relative;
    for (const name of managedNames) {
        if (relative.startsWith(`${name}.tmp-`)) return name;
    }
    return null;
}

function isManaged(filePath) {
    return logicalName(filePath) !== null;
}

async function initialize() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ngf_bot_state_files (
            name TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    const result = await pool.query("SELECT name, content FROM ngf_bot_state_files");
    for (const row of result.rows) store.set(row.name, row.content);

    for (const name of managedNames) {
        if (store.has(name)) continue;
        const physicalPath = path.join(dataDir, name);
        if (!fs.existsSync(physicalPath)) continue;
        const content = fs.readFileSync(physicalPath, "utf8");
        store.set(name, content);
        await pool.query(
            "INSERT INTO ngf_bot_state_files (name, content, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (name) DO NOTHING",
            [name, content]
        );
    }

    const originalExistsSync = fs.existsSync.bind(fs);
    const originalReadFileSync = fs.readFileSync.bind(fs);
    const originalWriteFileSync = fs.writeFileSync.bind(fs);
    const originalRenameSync = fs.renameSync.bind(fs);
    const originalCopyFileSync = fs.copyFileSync.bind(fs);
    const originalUnlinkSync = fs.unlinkSync.bind(fs);

    fs.existsSync = filePath => {
        if (!isManaged(filePath)) return originalExistsSync(filePath);
        const resolved = path.resolve(filePath);
        if (temporaryContents.has(resolved)) return true;
        return store.has(logicalName(filePath));
    };

    fs.readFileSync = (filePath, options) => {
        if (!isManaged(filePath)) return originalReadFileSync(filePath, options);
        const resolved = path.resolve(filePath);
        const name = logicalName(filePath);
        const content = temporaryContents.has(resolved) ? temporaryContents.get(resolved) : store.get(name);
        if (content === undefined) {
            const error = new Error(`ENOENT: no such file or directory, open '${filePath}'`);
            error.code = "ENOENT";
            error.path = filePath;
            throw error;
        }
        return options && (options === "buffer" || options.encoding === null) ? Buffer.from(content) : content;
    };

    fs.writeFileSync = (filePath, data, options) => {
        if (typeof filePath !== "string" || !isManaged(filePath)) return originalWriteFileSync(filePath, data, options);
        const resolved = path.resolve(filePath);
        const name = logicalName(filePath);
        const content = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        if (managedNames.has(name) && resolved.endsWith(name)) {
            store.set(name, content);
            persist(name, content);
            return;
        }
        temporaryContents.set(resolved, content);
    };

    fs.renameSync = (oldPath, newPath) => {
        const targetName = typeof newPath === "string" ? logicalName(newPath) : null;
        if (!targetName) return originalRenameSync(oldPath, newPath);
        const oldResolved = path.resolve(oldPath);
        let content;
        if (temporaryContents.has(oldResolved)) {
            content = temporaryContents.get(oldResolved);
            temporaryContents.delete(oldResolved);
        } else {
            content = originalReadFileSync(oldPath, "utf8");
            originalUnlinkSync(oldPath);
        }
        store.set(targetName, content);
        persist(targetName, content);
    };

    fs.copyFileSync = (source, destination, mode) => {
        const sourceName = typeof source === "string" ? logicalName(source) : null;
        const destinationName = typeof destination === "string" ? logicalName(destination) : null;
        if (!sourceName && !destinationName) return originalCopyFileSync(source, destination, mode);
        let content;
        if (sourceName) {
            content = store.get(sourceName);
            if (content === undefined) {
                const error = new Error(`ENOENT: no such file or directory, copyfile '${source}'`);
                error.code = "ENOENT";
                throw error;
            }
        } else {
            content = originalReadFileSync(source, "utf8");
        }
        if (destinationName) {
            store.set(destinationName, content);
            persist(destinationName, content);
        } else {
            originalWriteFileSync(destination, content, { encoding: "utf8" });
        }
    };

    fs.unlinkSync = filePath => {
        if (!isManaged(filePath)) return originalUnlinkSync(filePath);
        const resolved = path.resolve(filePath);
        if (temporaryContents.delete(resolved)) return;
        const name = logicalName(filePath);
        if (!store.has(name)) {
            const error = new Error(`ENOENT: no such file or directory, unlink '${filePath}'`);
            error.code = "ENOENT";
            throw error;
        }
        store.delete(name);
        writeQueue = writeQueue.then(() => pool.query("DELETE FROM ngf_bot_state_files WHERE name = $1", [name])).catch(error => console.error("Neon delete failed:", error.message));
    };
}

async function flush() {
    await writeQueue;
    await pool.end();
}

module.exports = { initialize, flush, pool, tableName: "ngf_bot_state_files" };
