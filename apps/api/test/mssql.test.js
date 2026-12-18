import assert from "node:assert/strict";
import test from "node:test";
import {
  deleteByDocId,
  deleteByDocIdStatement,
  previewByDocId,
  previewByDocIdStatement,
  shapeSqlPreview,
  SQL_PREVIEW_ROW_LIMIT,
  readMssqlConfig,
} from "../src/services/mssql.js";

/** @type {string[]} */
const tables = [
  "RAMW_Report_Master",
  "RAMW_Rated_Entities",
  "RAMW_Ratings",
  "RAMW_Related_Criteria_Methodologies",
  "RAMW_Corporate_Information",
  "RAMW_Directors",
  "RAMW_Key_Management",
  "RAMW_Major_Shareholders",
  "RAMW_Major_Subsidiaries",
  "RAMW_Financial_Header",
  "RAMW_Financial_Details",
  "RAMW_PeerComp_Header",
  "RAMW_PeerComp_Details",
];

test("TABLES is parsed as string[]", () => {
  const config = readMssqlConfig({
    MSSQL_HOST: "sql.example",
    MSSQL_PORT: "1433",
    MSSQL_DATABASE: "ram",
    MSSQL_USER: "ram",
    MSSQL_PASSWORD: "secret",
    MSSQL_ENCRYPT: "true",
    MSSQL_TRUST_SERVER_CERTIFICATE: "false",
    TABLES: tables.join(", "),
  });

  assert.equal(config.host, "sql.example");
  assert.equal(config.port, 1433);
  assert.equal(config.encrypt, true);
  assert.equal(config.trustServerCertificate, false);
  assert.deepEqual(config.tables, tables);
});

test("delete statement removes Doc_ID from every configured table", () => {
  const statement = deleteByDocIdStatement(tables);
  assert.deepEqual(
    statement.split(";\n"),
    tables.map((table) => `DELETE FROM [${table}] WHERE [Doc_ID] = @docId`)
  );
});

test("table names that are not identifiers are rejected", () => {
  assert.throws(() => deleteByDocIdStatement(["RAMW_Report_Master; DROP TABLE Jobs"]));
});

test("deleteByDocId does not connect when SQL Server is not configured", async () => {
  await assert.rejects(deleteByDocId("20240103-abc12345", {}), /not configured/);
});

test("preview statement counts and samples every configured table", () => {
  const statement = previewByDocIdStatement(tables);
  assert.deepEqual(
    statement.split(";\n"),
    tables.flatMap((table) => [
      `SELECT COUNT(*) AS [recordCount] FROM [${table}] WHERE [Doc_ID] = @docId`,
      `SELECT TOP (${SQL_PREVIEW_ROW_LIMIT}) * FROM [${table}] WHERE [Doc_ID] = @docId`,
    ])
  );
});

test("preview rejects table names that are not identifiers", () => {
  assert.throws(() => previewByDocIdStatement(["RAMW_Ratings; DROP TABLE Jobs"]));
});

test("previewByDocId does not connect when SQL Server is not configured", async () => {
  await assert.rejects(previewByDocId("20240103-abc12345", {}), /not configured/);
});

test("shaped preview totals each table and keeps cell types", () => {
  const longText = "x".repeat(600);
  const preview = shapeSqlPreview("20240103-abc12345", ["RAMW_Report_Master", "RAMW_Ratings"], [
    [{ recordCount: 2 }],
    [{ Doc_ID: "20240103-abc12345", Name: longText, Active: true, Amount: 12 }],
    [{ recordCount: 0 }],
    [],
  ]);

  assert.equal(preview.docId, "20240103-abc12345");
  assert.equal(preview.total, 2);
  assert.equal(preview.tables[0].count, 2);
  assert.deepEqual(preview.tables[0].columns, ["Doc_ID", "Name", "Active", "Amount"]);
  assert.equal(preview.tables[0].rows[0][1].length, 501);
  assert.equal(preview.tables[0].rows[0][2], true);
  assert.equal(preview.tables[0].rows[0][3], 12);
  assert.equal(preview.tables[1].count, 0);
  assert.deepEqual(preview.tables[1].rows, []);
});
