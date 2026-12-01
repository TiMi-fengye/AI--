"use strict";

const { RECRUITMENT_DDL, RECRUITMENT_TABLES } = require("./hr-recruitment");
const { TRAINING_DDL, TRAINING_TABLES } = require("./hr-training");

const DEVELOPMENT_TABLES = Object.freeze([...RECRUITMENT_TABLES, ...TRAINING_TABLES, "hr_development_meta"]);
const DEVELOPMENT_DDL = Object.freeze([...RECRUITMENT_DDL, ...TRAINING_DDL,
  "CREATE TABLE IF NOT EXISTS hr_development_meta (id TINYINT UNSIGNED PRIMARY KEY, schema_version INT UNSIGNED NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"]);

async function developmentInventory(db) {
  const [rows] = await db.query("SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND (LEFT(TABLE_NAME, 15) = 'hr_recruitment_' OR LEFT(TABLE_NAME, 12) = 'hr_training_' OR TABLE_NAME = 'hr_development_meta')");
  return rows;
}

async function verifyDevelopmentSchema(db) {
  const rows = await developmentInventory(db);
  if (rows.length !== DEVELOPMENT_TABLES.length || rows.some(row => !DEVELOPMENT_TABLES.includes(row.name) || row.engine !== "InnoDB")) {
    throw new Error("招聘培训表结构尚未安装，请先执行增量迁移");
  }
  const [markers] = await db.query("SELECT id, schema_version FROM hr_development_meta");
  if (markers.length !== 1 || Number(markers[0].id) !== 1 || Number(markers[0].schema_version) !== 1) {
    throw new Error("招聘培训表版本不匹配，请先执行增量迁移");
  }
  return { schemaVersion: 1, tables: DEVELOPMENT_TABLES.slice() };
}

// This entry is for deployment only. Normal server startup checks the schema.
async function installDevelopmentSchema(connection) {
  const [[lock]] = await connection.query("SELECT GET_LOCK('hr-development-schema-v1', 8) AS acquired");
  if (Number(lock.acquired) !== 1) throw new Error("已有招聘培训增量迁移在运行");
  try {
    const rows = await developmentInventory(connection);
    if (rows.length) return verifyDevelopmentSchema(connection);
    const created = [];
    try {
      for (let index = 0; index < DEVELOPMENT_DDL.length; index++) {
        const name = DEVELOPMENT_TABLES[index];
        if (!/^[a-z_]+$/.test(name) || !new RegExp(`^CREATE TABLE IF NOT EXISTS \\x60?${name}\\x60?\\s*\\(`, "i").test(DEVELOPMENT_DDL[index])) {
          throw new Error("增量迁移表清单与定义不一致");
        }
        await connection.query(DEVELOPMENT_DDL[index]);
        created.push(name);
      }
      await connection.query("INSERT INTO hr_development_meta (id, schema_version) VALUES (1, 1)");
      return await verifyDevelopmentSchema(connection);
    } catch (error) {
      // DDL commits independently. Clean only tables created by this invocation,
      // under its migration lock and while the application is stopped.
      let review = false;
      for (const name of created.reverse()) {
        try {
          const [[row]] = await connection.query(`SELECT COUNT(*) AS count FROM \`${name}\``);
          if (Number(row.count) === 0 || (name === "hr_development_meta" && Number(row.count) === 1)) {
            await connection.query(`DROP TABLE \`${name}\``);
          } else review = true;
        } catch (_) { review = true; }
      }
      if (review) throw new Error("招聘培训建表未完成，保留现场供管理员核对");
      throw error;
    }
  } finally { await connection.query("SELECT RELEASE_LOCK('hr-development-schema-v1')"); }
}

module.exports = { DEVELOPMENT_TABLES, verifyDevelopmentSchema, installDevelopmentSchema };

async function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--apply", "--verify"].includes(mode) || process.getuid?.() !== 0) {
    throw new Error("Use the reviewed deployment tool on the server");
  }
  if (mode === "--apply") {
    const state = require("node:child_process").execFileSync("systemctl", ["show", "hr-system.service", "-p", "ActiveState", "--value"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    if (state.trim() !== "inactive") throw new Error("Stop the service before creating the tables");
  }
  const fs = require("node:fs");
  const path = require("node:path");
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));
  const mysql = config.mysql || {};
  const options = { host: process.env.HR_MYSQL_HOST || mysql.host || "127.0.0.1", port: Number(process.env.HR_MYSQL_PORT || mysql.port || 3306),
    database: process.env.HR_MYSQL_DATABASE || mysql.database || "hr_system", user: process.env.HR_MYSQL_USER || mysql.user || "hrsystem",
    password: process.env.HR_MYSQL_PASSWORD || mysql.password || "", charset: "utf8mb4" };
  if (!["127.0.0.1", "localhost"].includes(options.host) || options.port !== 3306 || !options.password ||
      !/^[a-z0-9_-]{1,64}$/i.test(options.database)) throw new Error("Existing local MySQL configuration is required");
  const connection = await require("mysql2/promise").createConnection(options);
  try {
    const [core] = await connection.query("SELECT schema_version, initialized FROM hr_schema_meta WHERE id = 1");
    if (core.length !== 1 || Number(core[0].schema_version) !== 1 || Number(core[0].initialized) !== 1) throw new Error("Existing personnel schema is not initialized");
    const result = await (mode === "--apply" ? installDevelopmentSchema : verifyDevelopmentSchema)(connection);
    process.stdout.write(JSON.stringify({ status: "HR_DEVELOPMENT_SCHEMA_READY", ...result }) + "\n");
  } finally { await connection.end(); }
}

if (require.main === module) main().catch(() => {
  process.stderr.write("Recruitment and training schema check stopped; private diagnostics hidden\n");
  process.exitCode = 1;
});
