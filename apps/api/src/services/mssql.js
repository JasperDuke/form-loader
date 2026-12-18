import sql from "mssql";

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * @typedef {Object} MssqlConfig
 * @property {string} host
 * @property {number} port
 * @property {string} database
 * @property {string} user
 * @property {string} password
 * @property {boolean} encrypt
 * @property {boolean} trustServerCertificate
 * @property {string[]} tables
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {MssqlConfig}
 */
export function readMssqlConfig(env = process.env) {
  const parsedPort = Number(env.MSSQL_PORT || 1433);
  return {
    host: String(env.MSSQL_HOST || "").trim(),
    port: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 1433,
    database: String(env.MSSQL_DATABASE || "").trim(),
    user: String(env.MSSQL_USER || "").trim(),
    password: String(env.MSSQL_PASSWORD || ""),
    encrypt: env.MSSQL_ENCRYPT !== "false",
    trustServerCertificate: env.MSSQL_TRUST_SERVER_CERTIFICATE === "true",
    tables: String(env.TABLES || "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  };
}

/**
 * @param {string} message
 * @param {number} status
 */
function configError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * @param {MssqlConfig} config
 */
export function assertMssqlConfig(config) {
  if (!config.host || !config.database || !config.user) {
    throw configError("SQL Server connection is not configured.", 503);
  }
  if (!config.tables.length) {
    throw configError("SQL Server tables are not configured.", 503);
  }
  for (const table of config.tables) {
    if (!TABLE_NAME.test(table)) {
      throw configError(`Invalid SQL table name: ${table}`, 500);
    }
  }
}

export const SQL_PREVIEW_ROW_LIMIT = 10;
const CELL_TEXT_LIMIT = 500;

/**
 * @typedef {string | number | boolean | null} SqlCell
 * @typedef {Object} SqlTablePreview
 * @property {string} table
 * @property {number} count
 * @property {string[]} columns
 * @property {SqlCell[][]} rows
 * @typedef {Object} SqlPreview
 * @property {string} docId
 * @property {number} total
 * @property {SqlTablePreview[]} tables
 */

/**
 * Count plus a short row preview for one Doc_ID in every configured table.
 * @param {string[]} tables
 * @returns {string}
 */
export function previewByDocIdStatement(tables) {
  return tables
    .flatMap((table) => {
      if (!TABLE_NAME.test(table)) {
        throw configError(`Invalid SQL table name: ${table}`, 500);
      }
      return [
        `SELECT COUNT(*) AS [recordCount] FROM [${table}] WHERE [Doc_ID] = @docId`,
        `SELECT TOP (${SQL_PREVIEW_ROW_LIMIT}) * FROM [${table}] WHERE [Doc_ID] = @docId`,
      ];
    })
    .join(";\n");
}

/**
 * @param {unknown} value
 * @returns {SqlCell}
 */
function cellValue(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return "[binary]";
  if (typeof value === "string") {
    return value.length > CELL_TEXT_LIMIT ? `${value.slice(0, CELL_TEXT_LIMIT)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  return JSON.stringify(value);
}

/**
 * @param {object[] | undefined} recordset
 * @returns {string[]}
 */
function columnNames(recordset) {
  if (recordset && typeof recordset === "object" && "columns" in recordset && recordset.columns) {
    return Object.keys(recordset.columns);
  }
  const first = recordset?.[0];
  return first ? Object.keys(first) : [];
}

/**
 * @param {string} docId
 * @param {string[]} tables
 * @param {object[][]} recordsets
 * @returns {SqlPreview}
 */
export function shapeSqlPreview(docId, tables, recordsets) {
  const shaped = tables.map((table, index) => {
    const countSet = recordsets[index * 2] || [];
    const rowSet = recordsets[index * 2 + 1] || [];
    const columns = columnNames(rowSet);
    return {
      table,
      count: Number(countSet[0]?.recordCount || 0),
      columns,
      rows: [...rowSet].slice(0, SQL_PREVIEW_ROW_LIMIT).map((row) =>
        columns.map((column) => cellValue(row[column]))
      ),
    };
  });
  return {
    docId,
    total: shaped.reduce((sum, table) => sum + table.count, 0),
    tables: shaped,
  };
}

/**
 * One batch that deletes the Doc_ID from every configured table.
 * @param {string[]} tables
 * @returns {string}
 */
export function deleteByDocIdStatement(tables) {
  return tables
    .map((table) => {
      if (!TABLE_NAME.test(table)) {
        throw configError(`Invalid SQL table name: ${table}`, 500);
      }
      return `DELETE FROM [${table}] WHERE [Doc_ID] = @docId`;
    })
    .join(";\n");
}

/** @type {Promise<sql.ConnectionPool> | null} */
let poolPromise = null;

/**
 * @param {MssqlConfig} config
 * @returns {Promise<sql.ConnectionPool>}
 */
function pool(config) {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool({
      server: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      connectionTimeout: 15000,
      requestTimeout: 30000,
      options: {
        encrypt: config.encrypt,
        trustServerCertificate: config.trustServerCertificate,
      },
    })
      .connect()
      .catch((error) => {
        poolPromise = null;
        throw error;
      });
  }
  return poolPromise;
}

/**
 * Read how many rows each configured table has for one Doc_ID, plus a short preview.
 * @param {string} docId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<SqlPreview>}
 */
export async function previewByDocId(docId, env = process.env) {
  const config = readMssqlConfig(env);
  assertMssqlConfig(config);
  const value = String(docId || "").trim();
  if (!value) throw configError("Doc_ID is required.", 400);

  const connection = await pool(config);
  const request = connection.request();
  request.multiple = true;
  const result = await request
    .input("docId", sql.NVarChar(256), value)
    .query(previewByDocIdStatement(config.tables));
  return shapeSqlPreview(value, config.tables, result.recordsets || []);
}

/**
 * Delete rows for one Doc_ID from every table in TABLES.
 * @param {string} docId
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function deleteByDocId(docId, env = process.env) {
  const config = readMssqlConfig(env);
  assertMssqlConfig(config);
  const value = String(docId || "").trim();
  if (!value) throw configError("Doc_ID is required.", 400);

  const connection = await pool(config);
  const statement = deleteByDocIdStatement(config.tables);
  const transaction = new sql.Transaction(connection);
  await transaction.begin();
  try {
    await new sql.Request(transaction).input("docId", sql.NVarChar(256), value).query(statement);
    await transaction.commit();
  } catch (error) {
    await transaction.rollback().catch(() => {});
    throw error;
  }
}
