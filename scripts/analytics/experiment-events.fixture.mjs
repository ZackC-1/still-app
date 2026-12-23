// Execute the generated CTEs on synthetic events. SQLite supplies joins,
// grouping and NULL semantics. The adapter supplies the ClickHouse functions
// and converts the handful of interval literals to timestamp milliseconds.
export async function withEvents(id, startDate, run) {
  const {DatabaseSync} = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE events (timestamp INTEGER, event TEXT, device TEXT, surface TEXT, variant TEXT, assigned TEXT, experiment TEXT, returning_flag TEXT, person_id TEXT, uuid TEXT, term TEXT)");
    db.function("fromUnixTimestamp64Milli", ms => ms);
    db.function("toInt64", ms => ms);
    db.function("toString",s => String(s));
    db.aggregate("countIf",{start:0,step:(prev,yes)=>prev + (yes ? 1 : 0)});
    db.function("if", (condition, yes, no) => condition ? yes : no);
    for (const [name, select] of [["minIf",Math.min],["maxIf",Math.max]]) {
      db.aggregate(name,{start: null, step: (prev, v, yes) => !yes ? prev : prev === null ? v : select(prev,v)});
    }
    db.aggregate("argMinIf",{
      start:null, step:(current,v,t,yes)=>yes && (!current || current.t > t) ? {t,v} : current,
      result:value=>value?.v ?? null,
    });
    db.aggregate("any",{start:null,step:(prev,v)=>prev ?? v});
    const insert = db.prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)");
    let serial = 0;
    const add = (device, event, minutes, props = {}) => {
      const chosen = props.variant ?? "control";
      insert.run(Date.parse(startDate)+minutes*60_000, event, device, props.surface ?? "chrome", chosen,
        props.assigned ?? chosen, id, props.returning ?? "false", props.person ?? device,
        props.receipt ?? String(++serial), props.term ?? null);
    };
    const aggregate = query => {
      const sql = query.replace(/properties\.\x60\$feature\/[^\x60]+\x60/g,"assigned")
        .replaceAll("properties.$device_id","device").replaceAll("properties.returning","returning_flag")
        .replaceAll("properties.","").replace(/INTERVAL (\d+) (DAY|MINUTE)/g,(_,n,u)=>String(Number(n)*(u==="DAY"?86_400_000:60_000)));
      const stmt=db.prepare(sql);
      stmt.setReturnArrays(true);
      return stmt.all();
    };
    const erase = subject => db.prepare("DELETE FROM events WHERE person_id = ?").run(subject);
    return await run({add, aggregate, erase});
  } finally {db.close();}
}
