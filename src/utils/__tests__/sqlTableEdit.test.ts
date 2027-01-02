import { describe, expect, it } from 'vitest';
import {
  analyzeEditableSqlQuery,
  buildLastInsertIdProbe,
  buildSqlMutationPlan,
  buildSqlSchemaProbeQuery,
  buildSqlUpdateStatements,
  getOriginalSqlCell,
  getRequiredInsertColumnIndices,
  isActiveReplCompatibleWithSql,
  parseLastInsertIdOutput,
  parseSqlSchemaProbeOutput,
  parseStructuredCommandOutput,
  refineInsertRollbackStatements,
  resolvePrimaryKeyHeaderIndices,
  splitSqlStatements,
} from '../structuredOutput';
import {
  buildReplCatalogProbeQuery,
  createEmptyReplSchemaCatalog,
  extractReplCompletionToken,
  harvestReplCatalogFromOutput,
  replCompletionCandidates,
} from '../replSession';

describe('SQL Smart Table inline editing (Phase 1 safe UPDATE generator)', () => {
  it('preserves rawCells and sqlTableFormat when parsing MySQL box & psql pipe tables', () => {
    const mysqlOut = [
      '+----+----------+--------+------+',
      '| id | username | status | bio  |',
      '+----+----------+--------+------+',
      '|  1 | alice    | active |      |',
      '|  2 | bob      | NULL   | hi   |',
      '+----+----------+--------+------+',
    ].join('\n');

    const parsed = parseStructuredCommandOutput('SELECT id, username, status, bio FROM users;', mysqlOut);
    expect(parsed).not.toBeNull();
    expect(parsed!.kind).toBe('sql_table');
    expect(parsed!.sqlTableFormat).toBe('box');
    expect(parsed!.rows[0].cells[3]).toBe('—');
    expect(parsed!.rows[0].rawCells?.[3]).toBe('');
    expect(parsed!.rows[1].rawCells?.[2]).toBe('NULL');

    const bioOrig = getOriginalSqlCell(parsed!.rows[0], 3, 'mysql');
    expect(bioOrig).toEqual({ value: '', isNull: false, ambiguousEmptyNull: false });

    const nullOrig = getOriginalSqlCell(parsed!.rows[1], 2, 'mysql');
    expect(nullOrig).toEqual({ value: '', isNull: true });
  });

  it('allows single-table SELECT with comments, schema prefix, aliases, and strings containing JOIN', () => {
    const rows = [
      { cells: ['1', 'alice', 'join us', '5'], rawCells: ['1', 'alice', 'join us', '5'] },
      { cells: ['2', 'bob', 'ok', '3'], rawCells: ['2', 'bob', 'ok', '3'] },
    ];
    const target = analyzeEditableSqlQuery({
      command:
        "-- inspect users\nSELECT u.id, u.name AS user_name, u.note, LENGTH(u.name) AS name_len FROM `app_db`.`users` u WHERE u.note != 'left join';",
      headers: ['id', 'user_name', 'note', 'name_len'],
      rows,
      replDialect: 'mysql',
    });

    expect(target.editable).toBe(true);
    expect(target.tableParts).toEqual(['app_db', 'users']);
    expect(target.tableDisplay).toBe('app_db.users');
    expect(target.readOnlyCols).toEqual([3]);
    expect(target.columnNameMap[1]).toBe('name');
    expect(target.suggestedKeyCols).toEqual([0]);
  });

  it('rejects non-SELECT, JOIN, comma-JOIN, GROUP BY, DISTINCT, UNION, subqueries, and paged outputs', () => {
    const rows = [{ cells: ['1', 'a'], rawCells: ['1', 'a'] }];
    const headers = ['id', 'name'];

    expect(
      analyzeEditableSqlQuery({ command: 'SHOW TABLES;', headers: ['Tables'], rows: [{ cells: ['u'] }] }).reason
    ).toBe('not_select');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT u.id, o.name FROM users u LEFT JOIN orders o ON u.id = o.user_id;',
        headers,
        rows,
      }).reason
    ).toBe('join_query');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT a.id, b.name FROM users a, profiles b WHERE a.id = b.id;',
        headers,
        rows,
      }).reason
    ).toBe('join_query');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT id, COUNT(*) FROM users GROUP BY id;',
        headers,
        rows,
      }).reason
    ).toBe('aggregate_or_group');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT DISTINCT id, name FROM users;',
        headers,
        rows,
      }).reason
    ).toBe('aggregate_or_group');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT id, name FROM (SELECT id, name FROM users) t;',
        headers,
        rows,
      }).reason
    ).toBe('union_or_subquery');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT id, name FROM users UNION SELECT id, name FROM admins;',
        headers,
        rows,
      }).reason
    ).toBe('union_or_subquery');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT id, name FROM users;',
        headers,
        rows,
        pagerPartial: true,
      }).reason
    ).toBe('pager_partial');

    expect(
      analyzeEditableSqlQuery({
        command: 'SELECT id, name FROM users; SELECT 1;',
        headers,
        rows,
      }).reason
    ).toBe('multi_statement');
  });

  it('generates dialect-accurate, properly escaped UPDATE statements with LIMIT 1 for MySQL and quotes for PostgreSQL', () => {
    const rows = [
      { cells: ['1', 'alice', 'active', '00123'], rawCells: ['1', 'alice', 'active', '00123'] },
      { cells: ['2', 'bob', 'NULL', '00456'], rawCells: ['2', 'bob', 'NULL', '00456'] },
    ];
    const headers = ['id', 'username', 'status', 'zip_code'];

    const mysqlTarget = analyzeEditableSqlQuery({
      command: 'SELECT id, username, status, zip_code FROM users;',
      headers,
      rows,
      replDialect: 'mysql',
    });
    const mysqlBuild = buildSqlUpdateStatements({
      target: mysqlTarget,
      headers,
      rows,
      edits: {
        0: {
          1: { value: "o'reilly\\ops", isNull: false },
          2: { value: '', isNull: true },
          3: { value: '00999', isNull: false },
        },
      },
      keyColIndices: [0],
    });

    expect(mysqlBuild.warnings).toEqual([]);
    expect(mysqlBuild.statements).toEqual([
      "UPDATE `users` SET `username` = 'o''reilly\\\\ops', `status` = NULL, `zip_code` = '00999' WHERE `id` = 1 LIMIT 1;",
    ]);

    const pgTarget = analyzeEditableSqlQuery({
      command: 'SELECT id, username, status, zip_code FROM public.users;',
      headers,
      rows,
      replDialect: 'postgres',
    });
    const pgBuild = buildSqlUpdateStatements({
      target: pgTarget,
      headers,
      rows,
      edits: {
        1: { 2: { value: "ready's", isNull: false } },
      },
      keyColIndices: [0],
    });
    expect(pgBuild.statements).toEqual([
      `UPDATE "public"."users" SET "status" = 'ready''s' WHERE "id" = 2;`,
    ]);
  });

  it('blocks UPDATE generation when no WHERE key is selected and warns on non-unique or NULL keys', () => {
    const rows = [
      { cells: ['1', 'dup', 'a'], rawCells: ['1', 'dup', 'a'] },
      { cells: ['2', 'dup', 'b'], rawCells: ['2', 'dup', 'b'] },
      { cells: ['3', 'NULL', 'c'], rawCells: ['3', 'NULL', 'c'] },
    ];
    const headers = ['id', 'group_key', 'val'];
    const target = analyzeEditableSqlQuery({
      command: 'SELECT id, group_key, val FROM items;',
      headers,
      rows,
      replDialect: 'postgres',
    });

    const noKey = buildSqlUpdateStatements({
      target,
      headers,
      rows,
      edits: { 0: { 2: { value: 'x', isNull: false } } },
      keyColIndices: [],
    });
    expect(noKey.blockedReason).toBe('no_key_columns');
    expect(noKey.statements).toEqual([]);

    const risky = buildSqlUpdateStatements({
      target,
      headers,
      rows,
      edits: {
        0: { 2: { value: 'x', isNull: false } },
        2: { 2: { value: 'z', isNull: false } },
      },
      keyColIndices: [1],
    });
    expect(risky.warnings).toContain('non_unique_key');
    expect(risky.warnings).toContain('null_in_key');
    expect(risky.statements[1]).toContain('"group_key" IS NULL');
  });

  it('splits multi-statement SQL safely without breaking on semicolons inside string literals', () => {
    const sql = [
      "UPDATE `users` SET `note` = 'a;b;c' WHERE `id` = 1 LIMIT 1;",
      "-- comment with ; ignored",
      "UPDATE `users` SET `note` = 'd' WHERE `id` = 2 LIMIT 1;",
    ].join('\n');
    const stmts = splitSqlStatements(sql);
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toBe("UPDATE `users` SET `note` = 'a;b;c' WHERE `id` = 1 LIMIT 1;");
    expect(stmts[1]).toContain("WHERE `id` = 2 LIMIT 1;");
  });

  it('verifies active REPL dialect compatibility before permitting direct execution', () => {
    expect(isActiveReplCompatibleWithSql('mysql', 'mysql')).toBe(true);
    expect(isActiveReplCompatibleWithSql('mariadb', 'mysql')).toBe(true);
    expect(isActiveReplCompatibleWithSql('postgres', 'mysql')).toBe(false);
    expect(isActiveReplCompatibleWithSql('redis', 'mysql')).toBe(false);
    expect(isActiveReplCompatibleWithSql(undefined, 'mysql')).toBe(false);
  });

  it('builds and parses MySQL SHOW COLUMNS, PostgreSQL catalog, and SQLite PRAGMA schema probes', () => {
    expect(buildSqlSchemaProbeQuery(['app', 'users'], 'mysql')).toBe(
      'SHOW COLUMNS FROM `app`.`users`;'
    );
    expect(buildSqlSchemaProbeQuery(['users'], 'sqlite')).toBe('PRAGMA table_info("users");');
    expect(buildSqlSchemaProbeQuery(['public', 'users'], 'postgres')).toContain(
      `to_regclass('"public"."users"')`
    );

    const mysqlProbeOut = [
      '+-----------+--------------+------+-----+---------+----------------+',
      '| Field     | Type         | Null | Key | Default | Extra          |',
      '+-----------+--------------+------+-----+---------+----------------+',
      '| tenant_id | int(11)      | NO   | PRI | NULL    |                |',
      '| user_id   | bigint(20)   | NO   | PRI | NULL    | auto_increment |',
      '| code      | varchar(32)  | NO   |     |         |                |',
      '| active    | boolean      | YES  |     | 1       |                |',
      '+-----------+--------------+------+-----+---------+----------------+',
    ].join('\n');
    const mysqlSchema = parseSqlSchemaProbeOutput(mysqlProbeOut, 'users', 'mysql');
    expect(mysqlSchema).not.toBeNull();
    expect(mysqlSchema!.primaryKeyColumns).toEqual(['tenant_id', 'user_id']);
    expect(mysqlSchema!.columns['code'].category).toBe('string');
    expect(mysqlSchema!.columns['user_id'].autoIncrement).toBe(true);
    expect(mysqlSchema!.columns['active'].category).toBe('boolean');

    const pkIndices = resolvePrimaryKeyHeaderIndices(
      ['code', 'tenant_id', 'user_id'],
      {},
      mysqlSchema
    );
    expect(pkIndices).toEqual([1, 2]);

    // Default sqlite3 list mode (pipe-delimited without header borders)
    const sqliteListOut = [
      '0|id|INTEGER|1||1',
      '1|title|TEXT|0|untitled|0',
      '2|price|REAL|0|0|0',
    ].join('\n');
    const sqliteSchema = parseSqlSchemaProbeOutput(sqliteListOut, 'products', 'sqlite');
    expect(sqliteSchema).not.toBeNull();
    expect(sqliteSchema!.primaryKeyColumns).toEqual(['id']);
    expect(sqliteSchema!.columns['id'].autoIncrement).toBe(true);
    expect(sqliteSchema!.columns['price'].category).toBe('numeric');
    expect(sqliteSchema!.columns['title'].hasDefault).toBe(true);
  });

  it('builds Phase 2 UPDATE + DELETE + INSERT plans with schema typing, transaction wrap, and inverse rollback snapshots', () => {
    const rows = [
      { cells: ['1', '100', 'true', 'alice'], rawCells: ['1', '100', 'true', 'alice'] },
      { cells: ['2', '200', 'false', 'bob'], rawCells: ['2', '200', 'false', 'bob'] },
    ];
    const headers = ['id', 'code', 'enabled', 'name'];
    const target = analyzeEditableSqlQuery({
      command: 'SELECT * FROM public.accounts;',
      headers,
      rows,
      replDialect: 'postgres',
    });
    expect(target.isSelectStar).toBe(true);

    const schema = {
      tableDisplay: 'public.accounts',
      dialect: 'postgres' as const,
      primaryKeyColumns: ['id'],
      columns: {
        id: {
          name: 'id',
          rawType: 'bigint',
          category: 'numeric' as const,
          isPrimaryKey: true,
          nullable: false,
          autoIncrement: true,
          hasDefault: true,
        },
        // Even though values look like 100/200, DB schema says varchar -> must stay quoted!
        code: {
          name: 'code',
          rawType: 'character varying(32)',
          category: 'string' as const,
          isPrimaryKey: false,
          nullable: false,
          autoIncrement: false,
          hasDefault: false,
        },
        enabled: {
          name: 'enabled',
          rawType: 'boolean',
          category: 'boolean' as const,
          isPrimaryKey: false,
          nullable: false,
          autoIncrement: false,
          hasDefault: true,
        },
        name: {
          name: 'name',
          rawType: 'text',
          category: 'string' as const,
          isPrimaryKey: false,
          nullable: true,
          autoIncrement: false,
          hasDefault: false,
        },
      },
    };

    const plan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {
        0: {
          1: { value: '300', isNull: false },
          2: { value: 'false', isNull: false },
        },
      },
      deletedRowIndices: [1],
      insertedRows: [
        {
          1: { value: '999', isNull: false },
          2: { value: 'true', isNull: false },
          3: { value: 'charlie', isNull: false },
        },
      ],
      keyColIndices: [0],
      schema,
    });

    expect(plan.blockedReason).toBeUndefined();
    expect(plan.hasHighRiskDelete).toBe(true);
    expect(plan.wrapTransaction).toBe(true);
    expect(plan.warnings).toEqual([]);
    expect(plan.statements).toEqual([
      `UPDATE "public"."accounts" SET "code" = '300', "enabled" = FALSE WHERE "id" = 1;`,
      `DELETE FROM "public"."accounts" WHERE "id" = 2;`,
      `INSERT INTO "public"."accounts" ("code", "enabled", "name") VALUES ('999', TRUE, 'charlie');`,
    ]);
    expect(plan.sqlText).toBe(
      [
        'BEGIN;',
        `UPDATE "public"."accounts" SET "code" = '300', "enabled" = FALSE WHERE "id" = 1;`,
        `DELETE FROM "public"."accounts" WHERE "id" = 2;`,
        `INSERT INTO "public"."accounts" ("code", "enabled", "name") VALUES ('999', TRUE, 'charlie');`,
        'COMMIT;',
      ].join('\n')
    );
    expect(plan.rollbackStatements).toEqual([
      `UPDATE "public"."accounts" SET "code" = '100', "enabled" = TRUE WHERE "id" = 1;`,
      `INSERT INTO "public"."accounts" ("id", "code", "enabled", "name") VALUES (2, '200', FALSE, 'bob');`,
      `DELETE FROM "public"."accounts" WHERE "code" = '999' AND "enabled" = TRUE AND "name" = 'charlie';`,
    ]);
    expect(plan.insertRollbackMeta).toEqual([
      { rollbackIndex: 2, autoPkColName: 'id', needsAutoIdLookup: true },
    ]);
  });

  it('uses post-update key value in rollback WHERE when key column is edited and warns on partial-SELECT delete backup', () => {
    const rows = [{ cells: ['OLD_KEY', 'val1'], rawCells: ['OLD_KEY', 'val1'] }];
    const headers = ['code', 'val'];
    const target = analyzeEditableSqlQuery({
      command: 'SELECT code, val FROM configs;',
      headers,
      rows,
      replDialect: 'mysql',
    });
    expect(target.isSelectStar).toBe(false);

    const updatePlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: { 0: { 0: { value: 'NEW_KEY', isNull: false } } },
      keyColIndices: [0],
    });
    expect(updatePlan.statements).toEqual([
      "UPDATE `configs` SET `code` = 'NEW_KEY' WHERE `code` = 'OLD_KEY' LIMIT 1;",
    ]);
    expect(updatePlan.rollbackStatements).toEqual([
      "UPDATE `configs` SET `code` = 'OLD_KEY' WHERE `code` = 'NEW_KEY' LIMIT 1;",
    ]);

    const deletePlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      deletedRowIndices: [0],
      keyColIndices: [0],
    });
    expect(deletePlan.warnings).toContain('partial_delete_backup');
    expect(deletePlan.rollbackStatements).toEqual([
      "INSERT INTO `configs` (`code`, `val`) VALUES ('OLD_KEY', 'val1');",
    ]);
  });

  it('blocks INSERT submission until all required (NOT NULL without default/auto-increment) columns are populated', () => {
    const rows = [{ cells: ['1', 'alice', 'active'], rawCells: ['1', 'alice', 'active'] }];
    const headers = ['id', 'username', 'status'];
    const target = analyzeEditableSqlQuery({
      command: 'SELECT * FROM users;',
      headers,
      rows,
      replDialect: 'mysql',
    });
    const schema = {
      tableDisplay: 'users',
      dialect: 'mysql' as const,
      primaryKeyColumns: ['id'],
      columns: {
        id: {
          name: 'id',
          rawType: 'bigint',
          category: 'numeric' as const,
          isPrimaryKey: true,
          nullable: false,
          autoIncrement: true,
          hasDefault: false,
        },
        username: {
          name: 'username',
          rawType: 'varchar(64)',
          category: 'string' as const,
          isPrimaryKey: false,
          nullable: false,
          autoIncrement: false,
          hasDefault: false,
        },
        status: {
          name: 'status',
          rawType: 'varchar(16)',
          category: 'string' as const,
          isPrimaryKey: false,
          nullable: false,
          autoIncrement: false,
          hasDefault: true,
        },
      },
    };

    expect(getRequiredInsertColumnIndices(headers, target.columnNameMap, target.readOnlyCols, schema)).toEqual([1]);

    // Missing required `username` -> blocked
    const missingPlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      insertedRows: [{ 2: { value: 'pending', isNull: false } }],
      keyColIndices: [0],
      schema,
    });
    expect(missingPlan.blockedReason).toBe('missing_required_columns');
    expect(missingPlan.missingRequiredColumns).toEqual(['username']);
    expect(missingPlan.statements).toEqual([]);

    // Explicitly NULL on required `username` -> still blocked
    const nullPlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      insertedRows: [{ 1: { value: '', isNull: true } }],
      keyColIndices: [0],
      schema,
    });
    expect(nullPlan.blockedReason).toBe('missing_required_columns');

    // Populating `username` unblocks and generates INSERT
    const okPlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      insertedRows: [{ 1: { value: 'diana', isNull: false } }],
      keyColIndices: [0],
      schema,
    });
    expect(okPlan.blockedReason).toBeUndefined();
    expect(okPlan.statements).toEqual(["INSERT INTO `users` (`username`) VALUES ('diana');"]);
  });

  it('supports database.table completion (including empty prefix after dot, quoted identifiers, and live catalog harvest)', () => {
    let catalog = createEmptyReplSchemaCatalog();
    catalog = harvestReplCatalogFromOutput(
      catalog,
      'mysql',
      'SHOW DATABASES;',
      ['+----------+', '| Database |', '+----------+', '| app_prod |', '| billing  |', '+----------+'].join('\n')
    );
    catalog = harvestReplCatalogFromOutput(
      catalog,
      'mysql',
      'SHOW TABLES FROM app_prod;',
      ['+--------------------+', '| Tables_in_app_prod |', '+--------------------+', '| users              |', '| user_sessions      |', '| orders             |', '+--------------------+'].join('\n')
    );

    expect(buildReplCatalogProbeQuery('mysql', 'db_tables', 'app_prod')).toBe(
      'SHOW TABLES FROM `app_prod`;'
    );
    expect(extractReplCompletionToken('SELECT * FROM app_prod.')).toMatchObject({
      hasDot: true,
      qualifier: 'app_prod',
      tablePrefix: '',
    });

    // Empty prefix after `app_prod.` lists all tables in `app_prod`
    expect(replCompletionCandidates('SELECT * FROM app_prod.', 'mysql', [], catalog)).toEqual([
      'app_prod.users',
      'app_prod.user_sessions',
      'app_prod.orders',
    ]);

    // Prefix filter + backtick preservation
    expect(replCompletionCandidates('SELECT * FROM `app_prod`.us', 'mysql', [], catalog)).toEqual([
      '`app_prod`.users',
      '`app_prod`.user_sessions',
    ]);

    // Clause-aware FROM completion suggests `database.` prefixes as well
    expect(replCompletionCandidates('SELECT * FROM app', 'mysql', [], catalog)).toContain('app_prod.');

    // History fallback for qualified `schema.table` even without live catalog
    expect(
      replCompletionCandidates(
        'SELECT * FROM analytics.ev',
        'postgres',
        ['SELECT * FROM analytics.events LIMIT 10;'],
        createEmptyReplSchemaCatalog()
      )
    ).toEqual(['analytics.events']);
  });

  it('generates inverse DELETE rollback for INSERT rows and upgrades auto-increment rows via LAST_INSERT_ID', () => {
    const rows = [{ cells: ['1', 'alice', 'active'], rawCells: ['1', 'alice', 'active'] }];
    const headers = ['id', 'username', 'status'];
    const target = analyzeEditableSqlQuery({
      command: 'SELECT * FROM users;',
      headers,
      rows,
      replDialect: 'mysql',
    });

    // Case 1: Explicit PK filled -> immediate PK-based DELETE rollback
    const explicitPlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      insertedRows: [
        {
          0: { value: '101', isNull: false },
          1: { value: 'eve', isNull: false },
          2: { value: 'active', isNull: false },
        },
      ],
      keyColIndices: [0],
    });
    expect(explicitPlan.rollbackStatements).toEqual([
      'DELETE FROM `users` WHERE `id` = 101 LIMIT 1;',
    ]);
    expect(explicitPlan.insertRollbackMeta[0].needsAutoIdLookup).toBe(false);

    // Case 2: AUTO_INCREMENT PK omitted -> column-matched fallback upgraded via LAST_INSERT_ID()
    const autoPlan = buildSqlMutationPlan({
      target,
      headers,
      rows,
      edits: {},
      insertedRows: [
        {
          1: { value: 'frank', isNull: false },
          2: { value: '', isNull: true },
        },
      ],
      keyColIndices: [0],
    });
    expect(autoPlan.rollbackStatements).toEqual([
      "DELETE FROM `users` WHERE `username` = 'frank' AND `status` IS NULL LIMIT 1;",
    ]);
    expect(autoPlan.insertRollbackMeta[0]).toEqual({
      rollbackIndex: 0,
      autoPkColName: 'id',
      needsAutoIdLookup: true,
    });
    expect(buildLastInsertIdProbe('mysql')).toEqual({
      query: 'SELECT LAST_INSERT_ID();',
      allowInsideTx: true,
    });

    const mysqlLastIdOut = [
      '+------------------+',
      '| LAST_INSERT_ID() |',
      '+------------------+',
      '|              128 |',
      '+------------------+',
    ].join('\n');
    expect(parseLastInsertIdOutput(mysqlLastIdOut)).toBe('128');

    const refined = refineInsertRollbackStatements({
      target,
      rollbackStatements: autoPlan.rollbackStatements,
      insertRollbackMeta: autoPlan.insertRollbackMeta,
      capturedInsertIdOutputs: [mysqlLastIdOut],
      includeLimitOne: true,
    });
    expect(refined.rollbackStatements).toEqual([
      'DELETE FROM `users` WHERE `id` = 128 LIMIT 1;',
    ]);
  });
});
