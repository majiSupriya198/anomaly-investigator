// POC step 3: inspect Databricks schemas (read-only).
import { DatabricksSource } from '../integrations/databricks.js';
import { saveJson } from './common.js';

const db = DatabricksSource.fromEnv();
const cat = process.env.DBX_CATALOG ?? 'common_catalog', sch = process.env.DBX_SCHEMA ?? 'gather_data';
try {
  const tables = await db.query(`SHOW TABLES IN ${cat}.${sch}`);
  await saveJson('_dbx/tables.json', tables);
  const names = tables.map((t: any) => t.tableName ?? t.table_name);
  console.log(`${names.length} tables in ${cat}.${sch}:`, names.filter((n: string) => /sku|task|audit|price|history|report/i.test(n)).join(', '));

  for (const t of ['sku_detail_v2', 'task_audit']) {
    const cols = await db.query(`DESCRIBE TABLE ${cat}.${sch}.${t}`);
    await saveJson(`_dbx/describe_${t}.json`, cols);
    const top = cols.filter((c: any) => c.col_name && !c.col_name.startsWith('#'));
    console.log(`\n${t}:`);
    for (const c of top) console.log(`  ${c.col_name}  ${String(c.data_type).slice(0, 220)}`);
  }
} finally {
  await db.close();
}
