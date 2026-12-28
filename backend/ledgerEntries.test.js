"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const install=require("./finalFeatures");
const originalDate="2024-05-01T06:30:00.000Z";
const laterDate="2024-06-01T09:00:00.000Z";
const cashId="cash-test123456789012345678";
const cashBody={id:cashId,type:"DEBIT",amount:"80.50",person:"Canteen",occurredAt:laterDate,category:"Food",reason:"Lunch"};
function imported(overrides={}){
    return {transaction_id:"gmail-1",type:"DEBIT",amount:"120.00",person:"Merchant",occurred_at:originalDate,
        category:"Food",reason:"Lunch",status:"SUCCESS",entry_source:"GMAIL",hidden:false,original_import:null,edit_version:0,...overrides};
}
function edit(row,overrides={}){
    return {type:row.type,amount:String(row.amount),person:row.person,occurredAt:row.occurred_at,
        category:row.type==="DEBIT"&&row.category!=="Uncategorized"?row.category:null,reason:row.reason||"",version:row.edit_version,...overrides};
}
// Models the transaction, split, settlement and tombstone tables used by the handlers.
// These are route-level unit tests; they do not connect to the user's live database.
function fixture(){
    let state={rows:{"gmail-1":imported()},deleted:{},trash:{},shares:[],settlements:[]};
    let failWrite=false,failMigration=false,blocked=false;
    const routes={},queries=[];
    const app={};
    for(const method of ["get","post","patch","put","delete"])app[method]=(path,handler)=>routes[method.toUpperCase()+" "+path]=handler;
    function run(db,sql,args=[]){
        const q=sql.trim().replace(/\s+/g," ");
        queries.push({q,args});
        if(q.startsWith("ALTER TABLE transactions")){
            assert.match(q,/entry_source TEXT NOT NULL DEFAULT 'GMAIL'/);
            assert.match(q,/ALTER TABLE deleted_transactions ADD COLUMN IF NOT EXISTS entry_source/);
            if(failMigration)throw Error("mock migration failure");
            return {};
        }
        if(q.startsWith("SELECT to_regclass('transaction_trash')"))return {rows:[{ready:true}]};
        if(q.startsWith("INSERT INTO transaction_trash")){db.trash[args[0]]={snapshot:structuredClone(db.rows[args[0]]),shares:structuredClone(db.shares.filter(s=>s.transaction_id===args[0]))};return {};}
        if(q.startsWith("SELECT pg_advisory_xact_lock(hashtextextended"))return {};
        if(q.startsWith("SELECT pg_try_advisory_xact_lock"))return {rows:[{acquired:!blocked}]};
        if(q.startsWith("LOCK TABLE settlements"))return {};
        const id=args[0],row=db.rows[id];
        if(q.startsWith("SELECT 1 FROM deleted_transactions"))return {rowCount:Number(!!db.deleted[id])};
        if(q.startsWith("SELECT * FROM transactions WHERE transaction_id=$1")){
            assert.match(q,/FOR UPDATE$/);
            const found=row&&(!q.includes("AND NOT hidden")||!row.hidden);
            return {rowCount:Number(!!found),rows:found?[structuredClone(row)]:[]};
        }
        if(q.startsWith("INSERT INTO transactions(transaction_id,amount")){
            if(failWrite)throw Error("mock insert failure");
            const [id,amount,person,occurred_at,type,reason,category]=args;
            assert.equal(args.length,category===undefined?6:7);
            assert.ok(!db.rows[id]);
            db.rows[id]={transaction_id:id,amount,person,occurred_at,type,reason,category:category??"Uncategorized",
                entry_source:"CASH",status:"SUCCESS",hidden:false,edit_version:0,original_import:null};
            return {rowCount:1,rows:[{transaction_id:id,occurred_at}]};
        }
        if(q.startsWith("SELECT (EXISTS (SELECT 1 FROM expense_shares")){
            return {rows:[{locked:db.shares.some(x=>x.transaction_id===id)||db.settlements.some(x=>x.source_transaction_id===id)}]};
        }
        if(q.startsWith("UPDATE transactions SET original_import=")){
            if(failWrite)throw Error("mock update failure");
            const [id,amount,person,occurred_at,type,reason,version,changed,category]=args;
            assert.equal(args.length,category===undefined?8:9);
            assert.match(q,/entry_source='GMAIL' AND \$8::boolean AND original_import IS NULL/);
            assert.match(q,/WHERE transaction_id=\$1 AND edit_version=\$7 AND NOT hidden/);
            assert.ok(row&&!row.hidden&&row.edit_version===version);
            if(changed){
                if(row.entry_source==="GMAIL"&&!row.original_import)row.original_import={
                    amount:row.amount,person:row.person,occurred_at:row.occurred_at,type:row.type
                };
                Object.assign(row,{amount,person,occurred_at,type});
            }
            Object.assign(row,{reason,category:category??"Uncategorized",edit_version:version+1});
            return {rowCount:1,rows:[{transaction_id:id,occurred_at:row.occurred_at,edit_version:row.edit_version}]};
        }
        if(q.startsWith("SELECT transaction_id, COALESCE((original_import")){
            assert.match(q,/FOR UPDATE$/);
            return {rowCount:Number(!!row),rows:row?[{...row,occurred_at:row.original_import?.occurred_at??row.occurred_at}]:[]};
        }
        if(q.startsWith("SELECT 1 FROM settlements p WHERE p.source_transaction_id")){
            return {rowCount:Number(db.settlements.some(x=>x.source_transaction_id===id||db.shares.some(s=>s.transaction_id===id&&s.person.toLowerCase()===x.person.toLowerCase())))};
        }
        if(q.startsWith("INSERT INTO deleted_transactions(transaction_id,occurred_at,entry_source)")){
            assert.match(q,/COALESCE\(\(original_import->>'occurred_at'\)::timestamptz,occurred_at\)/);
            db.deleted[id]={transaction_id:id,occurred_at:row.original_import?.occurred_at??row.occurred_at,entry_source:row.entry_source};
            return {};
        }
        if(q.startsWith("DELETE FROM expense_shares")){db.shares=db.shares.filter(x=>x.transaction_id!==id);return {};}
        if(q.startsWith("DELETE FROM transactions")){delete db.rows[id];return {};}
        throw Error("Unexpected SQL: "+q);
    }
    const pool={async query(q,a){return run(state,q,a);},async connect(){
        let tx;
        return {async query(q,a){
            if(q==="BEGIN"){tx=structuredClone(state);return {};}
            if(q==="COMMIT"){state=tx;tx=null;return {};}
            if(q==="ROLLBACK"){tx=null;return {};}
            assert.ok(tx,"financial writes must happen inside a transaction");
            return run(tx,q,a);
        },release(){}};
    }};
    install(app,pool);
    async function call(method,path,body={},id="gmail-1"){
        const res={code:200,body:null,status(n){this.code=n;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;}};
        await routes[method+" "+path]({body,params:{id},get(){return undefined;}},res);
        return res;
    }
    return {call,queries,get state(){return state},failWrite(v){failWrite=v;},failMigration(v){failMigration=v;},blocked(v){blocked=v;}};
}

test("cash expense and income are real ledger rows with distinct source and retry-safe IDs",async()=>{
    const f=fixture();
    assert.equal((await f.call("POST","/transactions",cashBody)).code,201);
    const expense=structuredClone(f.state.rows[cashId]);
    assert.equal(expense.entry_source,"CASH");
    assert.equal(expense.amount,"80.50");
    assert.equal(expense.category,"Food");
    assert.equal(expense.original_import,null);
    assert.equal((await f.call("POST","/transactions",cashBody)).body.created,false);
    assert.equal((await f.call("POST","/transactions",{...cashBody,amount:"100"})).code,409);
    assert.deepEqual(f.state.rows[cashId],expense);
    const incomeId="cash-income1234567890000000";
    assert.equal((await f.call("POST","/transactions",{...cashBody,id:incomeId,type:"CREDIT",category:null,amount:"200",person:"Family"})).code,201);
    assert.equal(f.state.rows[incomeId].type,"CREDIT");
    assert.equal((await f.call("POST","/transactions",{...cashBody,id:incomeId,type:"CREDIT",category:null,amount:"200",person:"Family"})).body.created,false);
    assert.equal(Object.keys(f.state.rows).length,3);
});
test("invalid input never writes: zero, precision, negative, future, bad dates, category, sender, ID",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    for(const change of [
        {amount:"0"},{amount:"-10"},{amount:"1.001"},{amount:"1e2"},{amount:100},
        {occurredAt:"2024-02-31T10:00:00.000Z"},{occurredAt:"9999-01-01T00:00:00.000Z"},{occurredAt:"invalid"},
        {type:"TRANSFER"},{category:null},{category:"Unknown"},{type:"CREDIT"},{person:" "},{person:"a\nb"},{reason:"x".repeat(1001)},{id:"gmail-1"}
    ])assert.equal((await f.call("POST","/transactions",{...cashBody,...change})).code,400,JSON.stringify(change));
    assert.deepEqual(f.state,before);
    assert.equal(f.queries.length,0);
});
test("Gmail corrections retain original immutable import details, and stale updates fail",async()=>{
    const f=fixture(),original=structuredClone(f.state.rows["gmail-1"]);
    const first=await f.call("PATCH","/transactions/:id",edit(original,{amount:"100.25",person:"Correct shop",occurredAt:laterDate,reason:""}));
    assert.equal(first.code,200);
    const row=f.state.rows["gmail-1"],snapshot=structuredClone(row.original_import);
    assert.deepEqual(snapshot,{amount:original.amount,person:original.person,occurred_at:original.occurred_at,type:original.type});
    assert.equal(row.amount,"100.25");assert.equal(row.reason,null);
    assert.equal((await f.call("PATCH","/transactions/:id",edit(original,{amount:"500"}))).code,409);
    assert.equal((await f.call("PATCH","/transactions/:id",edit(row,{person:"Another correction",category:"Travel"}))).code,200);
    assert.deepEqual(f.state.rows["gmail-1"].original_import,snapshot);
    assert.equal(f.state.rows["gmail-1"].edit_version,2);
    assert.equal((await f.call("PATCH","/transactions/:id",edit(f.state.rows["gmail-1"],{type:"CREDIT",category:null}))).code,400);
});
test("cash direction can be corrected but row source never changes",async()=>{
    const f=fixture();
    await f.call("POST","/transactions",cashBody);
    const row=f.state.rows[cashId];
    assert.equal((await f.call("PATCH","/transactions/:id",edit(row,{type:"CREDIT",category:null,reason:"Cash received"}),cashId)).code,200);
    assert.equal(f.state.rows[cashId].type,"CREDIT");
    assert.equal(f.state.rows[cashId].entry_source,"CASH");
    assert.equal(f.state.rows[cashId].original_import,null);
});
test("split or linked repayment blocks core corrections, still permits notes and categories",async()=>{
    const f=fixture();
    f.state.shares.push({transaction_id:"gmail-1",person:"Friend",owed_amount:"20"});
    const before=structuredClone(f.state);
    for(const change of [{amount:"99"},{person:"Other shop"},{occurredAt:laterDate}])
        assert.equal((await f.call("PATCH","/transactions/:id",edit(before.rows["gmail-1"],change))).code,409);
    assert.deepEqual(f.state,before);
    assert.equal((await f.call("PATCH","/transactions/:id",edit(before.rows["gmail-1"],{category:"Travel",reason:"Bus"}))).code,200);
    assert.equal(f.state.rows["gmail-1"].original_import,null);
    f.state.rows["credit-1"]=imported({transaction_id:"credit-1",type:"CREDIT",category:null});
    f.state.settlements.push({source_transaction_id:"credit-1",person:"Friend"});
    assert.equal((await f.call("PATCH","/transactions/:id",edit(f.state.rows["credit-1"],{amount:"5"}),"credit-1")).code,409);
    assert.deepEqual(f.state.shares,before.shares);
});
test("hidden entries cannot be edited or retried without restoring",async()=>{
    const f=fixture();
    f.state.rows["gmail-1"].hidden=true;
    assert.equal((await f.call("PATCH","/transactions/:id",edit(f.state.rows["gmail-1"]))).code,404);
    await f.call("POST","/transactions",cashBody);
    f.state.rows[cashId].hidden=true;
    assert.equal((await f.call("POST","/transactions",cashBody)).code,409);
    assert.equal((await f.call("DELETE","/transactions/:id",{},cashId)).code,401);
});
test("deletion marks cash retry IDs and the original Gmail cursor, not corrected dates",async()=>{
    const f=fixture();
    await f.call("POST","/transactions",cashBody);
    await f.call("PATCH","/transactions/:id",edit(f.state.rows["gmail-1"],{occurredAt:laterDate}));
    assert.equal((await f.call("DELETE","/transactions/:id",{},cashId)).code,200);
    assert.equal(f.state.deleted[cashId].entry_source,"CASH");
    assert.equal((await f.call("POST","/transactions",cashBody)).code,409);
    assert.equal((await f.call("DELETE","/transactions/:id")).code,200);
    assert.equal(f.state.deleted["gmail-1"].occurred_at,originalDate);
    assert.equal(f.state.deleted["gmail-1"].entry_source,"GMAIL");
    assert.equal(f.state.trash["gmail-1"].snapshot.occurred_at,laterDate);
    assert.equal(f.state.trash[cashId].snapshot.entry_source,"CASH");
    assert.ok(f.queries.some(({q})=>q.startsWith("SELECT pg_advisory_xact_lock(hashtextextended")));
});
test("failed migrations and writes roll back cleanly, then retry",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    f.failMigration(true);
    assert.equal((await f.call("POST","/transactions",cashBody)).code,500);
    f.failMigration(false);f.failWrite(true);
    assert.equal((await f.call("POST","/transactions",cashBody)).code,500);
    assert.equal((await f.call("PATCH","/transactions/:id",edit(before.rows["gmail-1"],{amount:"25"}))).code,500);
    assert.deepEqual(f.state,before);
    f.failWrite(false);
    assert.equal((await f.call("POST","/transactions",cashBody)).code,201);
});
test("both sync paths ignore cash and use preserved original import dates",()=>{
    const source=fs.readFileSync(__dirname+"/index.js","utf8");
    const cursors=source.match(/SELECT GREATEST\(\(SELECT MAX\(COALESCE[^"]+AS latest/g)||[];
    assert.equal(cursors.length,2);
    for(const q of cursors){
        assert.match(q,/original_import->>'occurred_at'/);
        assert.match(q,/FROM transactions WHERE entry_source='GMAIL'/);
        assert.match(q,/FROM deleted_transactions WHERE entry_source='GMAIL'/);
    }
    assert.match(source,/WHERE NOT EXISTS \(SELECT 1 FROM deleted_transactions/);
    assert.match(source,/SET reason = \$1, edit_version = edit_version \+ 1/);
    assert.match(source,/SET category = \$1, edit_version = edit_version \+ 1/);
});
test("cash and edit APIs require the main access key; cron secret cannot mutate ledger",()=>{
    const src=fs.readFileSync(__dirname+"/index.js","utf8");
    const start=src.lastIndexOf('app.use((req, res, next) => {',src.indexOf('const action = req.path.match'));
    let auth;
    new Function("app",src.slice(start,src.indexOf("// GOOGLE OAUTH",start)))({use(fn){auth=fn;}});
    const oldKey=process.env.MOBILE_DEV_KEY,oldCron=process.env.CRON_SECRET;
    process.env.MOBILE_DEV_KEY="test-key";process.env.CRON_SECRET="test-cron";
    try{
        for(const [method,path] of [["POST","/transactions"],["PATCH","/transactions/gmail-1"]]){
            for(const key of [undefined,"wrong","test-key"]){
                let code;
                const req={method,path,get:n=>n==="x-dev-key"?key:n==="authorization"?"Bearer test-cron":undefined};
                auth(req,{status(n){code=n;return this;},send(){},json(){}},()=>code=200);
                assert.equal(code,key==="test-key"?200:401);
            }
        }
    }finally{
        if(oldKey===undefined)delete process.env.MOBILE_DEV_KEY;else process.env.MOBILE_DEV_KEY=oldKey;
        if(oldCron===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=oldCron;
    }
});
