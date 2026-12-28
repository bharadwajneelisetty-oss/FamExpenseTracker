"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const crypto=require("node:crypto");
const install=require("./finalFeatures");

// Route-level fixture models the two financial tables and the archive table.
// SQL is parameterized and matched explicitly; no production DB is used.
function fixture(){
    let state={
        shares:[
            {id:1,transaction_id:"expense-1",person:"Ji",owed_amount:1125},
            {id:2,transaction_id:"expense-2",person:"Rahul",owed_amount:5000},
            {id:3,transaction_id:"expense-3",person:"Yo",owed_amount:1200}
        ],
        settlements:[
            {id:10,person:"Ji",amount:1125,source_transaction_id:"credit-1",note:"matched"},
            {id:11,person:"Yo",amount:1200,source_transaction_id:null,note:"manual"},
            {id:12,person:"Credit",amount:100,source_transaction_id:null,note:"overpaid"}
        ],
        archive:{}
    };
    let failSettlement=false,failMigration=false,lockBusy=false,archiveBusy=false,schemaReady=false,migrations=0;
    const queries=[],routes={};
    const app={};
    for(const method of ["get","post","patch","put","delete"])app[method]=(p,h)=>routes[method.toUpperCase()+" "+p]=h;
    const normalize=s=>s.trim().toLowerCase();
    function balances(db){
        const names=new Set([...db.shares,...db.settlements].map(r=>r.person));
        return [...names].map(person=>{
            const owed=db.shares.filter(r=>r.person===person).reduce((n,r)=>n+r.owed_amount,0);
            const repaid=db.settlements.filter(r=>r.person===person).reduce((n,r)=>n+r.amount,0);
            const marker=db.archive[person];
            return {person,owed:String(owed),repaid:String(repaid),balance:String(owed-repaid),
                settled:owed===repaid,archived:owed===repaid&&!!marker&&marker.owed===String(owed)&&marker.repaid===String(repaid)};
        });
    }
    function run(db,sql,args=[]){
        const q=sql.trim().replace(/\s+/g," ");
        queries.push(q);
        if(q.startsWith("SELECT to_regclass"))return {rows:[{ready:schemaReady}]};
        if(q.startsWith("SET LOCAL lock_timeout")){assert.match(q,/statement_timeout/);return {};}
        if(q.includes("CREATE TABLE IF NOT EXISTS friend_archive")){
            migrations++;
            if(failMigration)throw Error("mock migration failure");
            schemaReady=true;return {};
        }
        if(q.includes("ALTER TABLE transactions")||q.startsWith("SELECT pg_advisory_xact_lock"))return {};
        if(q.startsWith("LOCK TABLE expense_shares")){
            assert.match(q,/settlements, friend_archive IN EXCLUSIVE MODE NOWAIT/);
            if(lockBusy)throw Object.assign(Error("busy"),{code:"55P03"});
            return {};
        }
        if(q.startsWith("WITH owed AS")){
            assert.match(q,/COALESCE\(b.balance=0 AND a.owed=b.owed AND a.repaid=b.repaid,FALSE\) AS archived/);
            let rows=balances(db);
            if(q.includes("WHERE b.person=$1"))rows=rows.filter(r=>r.person===args[0]);
            if(q.includes("WHERE lower(btrim(b.person))"))rows=rows.filter(r=>normalize(r.person)===normalize(args[1])&&r.person!==args[0]);
            return {rows};
        }
        if(q==="UPDATE expense_shares SET person=$2 WHERE person=$1"){
            db.shares.forEach(r=>{if(r.person===args[0])r.person=args[1];});
            return {};
        }
        if(q==="UPDATE settlements SET person=$2 WHERE person=$1"){
            if(failSettlement)throw Error("mock update failure");
            db.settlements.forEach(r=>{if(r.person===args[0])r.person=args[1];});
            return {};
        }
        if(q.startsWith("INSERT INTO friend_archive")&&q.includes("SELECT $2,owed,repaid")){
            if(db.archive[args[0]])db.archive[args[1]]={...db.archive[args[0]]};
            return {};
        }
        if(q.startsWith("INSERT INTO friend_archive")&&q.includes("VALUES($1,$2::numeric,$3::numeric)")){
            db.archive[args[0]]={owed:args[1],repaid:args[2]};
            return {};
        }
        if(q==="DELETE FROM friend_archive WHERE person=$1"){if(archiveBusy)throw Object.assign(Error("busy"),{code:"55P03"});delete db.archive[args[0]];return {};}
        throw Error("Unexpected SQL: "+q);
    }
    const pool={
        async connect(){
            let tx;
            return {
                async query(sql,args){
                    if(sql==="BEGIN"){tx=structuredClone(state);return {};}
                    if(sql==="COMMIT"){state=tx;tx=null;return {};}
                    if(sql==="ROLLBACK"){tx=null;return {};}
                    assert.ok(tx,"mutation must run inside a transaction");
                    return run(tx,sql,args);
                },release(){}
            };
        },
        async query(sql,args){return run(state,sql,args);}
    };
    const notify=install(app,pool);
    async function call(method,path,body={}){
        const res={code:200,body:null,status(n){this.code=n;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;}};
        await routes[method+" "+path]({body},res);
        return res;
    }
    return {call,queries,notify,get state(){return state},get migrations(){return migrations},
        failSettlement(v){failSettlement=v},failMigration(v){failMigration=v},lockBusy(v){lockBusy=v},archiveBusy(v){archiveBusy=v},schemaReady(v){schemaReady=v}};
}

test("rename edits both ledgers atomically, retaining amount, ID, notes and matched credit",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    const changed=await f.call("PATCH","/friends",{person:"Ji",name:"  Jay  "});
    assert.equal(changed.code,200);
    assert.deepEqual(changed.body,{person:"Ji",newName:"Jay",renamed:true});
    assert.deepEqual(f.state.shares[0],{...before.shares[0],person:"Jay"});
    assert.deepEqual(f.state.settlements[0],{...before.settlements[0],person:"Jay"});
    assert.deepEqual(f.state.shares.slice(1),before.shares.slice(1));
    const balances=(await f.call("GET","/balances")).body.balances;
    assert.ok(balances.some(b=>b.person==="Jay"&&b.balance==="0"));
    assert.ok(!balances.some(b=>b.person==="Ji"));
});

test("rename rejects duplicate names, invalid input, missing friend and rolls back partial failure",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    for(const name of ["","foo,bar","a".repeat(121),undefined,"line\nbreak"]){
        assert.equal((await f.call("PATCH","/friends",{person:"Ji",name})).code,400);
    }
    assert.equal((await f.call("PATCH","/friends",{person:"Ji",name:"rahul"})).code,409);
    assert.equal((await f.call("PATCH","/friends",{person:"Missing",name:"Test"})).code,404);
    f.failSettlement(true);
    assert.equal((await f.call("PATCH","/friends",{person:"Ji",name:"Jay"})).code,500);
    assert.deepEqual(f.state,before);
    f.failSettlement(false);
    assert.equal((await f.call("PATCH","/friends",{person:"Ji",name:"JI"})).code,200);
    assert.equal(f.state.shares[0].person,"JI");
});

test("delete is reversible, preserves all expense and repayment rows, and excludes friend suggestions",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    assert.equal((await f.call("DELETE","/friends",{person:"Ji"})).code,200);
    assert.deepEqual(f.state.shares,before.shares);
    assert.deepEqual(f.state.settlements,before.settlements);
    assert.ok(!(await f.call("GET","/friends")).body.friends.includes("Ji"));
    assert.equal((await f.call("GET","/balances")).body.balances.find(b=>b.person==="Ji").archived,true);
    assert.equal((await f.call("POST","/friends/restore",{person:"Ji"})).code,200);
    assert.ok((await f.call("GET","/friends")).body.friends.includes("Ji"));
    assert.deepEqual(f.state,before);
    assert.ok(!f.queries.some(q=>/^DELETE FROM (expense_shares|settlements|transactions)/.test(q)));
});

test("nonzero balances cannot be deleted, and new activity brings an archived friend back",async()=>{
    const f=fixture();
    assert.equal((await f.call("DELETE","/friends",{person:"Rahul"})).code,409);
    assert.equal((await f.call("DELETE","/friends",{person:"Credit"})).code,409);
    assert.equal((await f.call("DELETE","/friends",{person:"Ji"})).code,200);
    f.state.shares.push({id:4,transaction_id:"expense-4",person:"Ji",owed_amount:250});
    const b=(await f.call("GET","/balances")).body.balances.find(b=>b.person==="Ji");
    assert.equal(b.balance,"250");assert.equal(b.archived,false);
    assert.ok((await f.call("GET","/friends")).body.friends.includes("Ji"));
    assert.equal((await f.call("DELETE","/friends",{person:"Ji"})).code,409);
});

test("renaming an archived friend preserves their archive state, and restoration still works",async()=>{
    const f=fixture();
    await f.call("DELETE","/friends",{person:"Ji"});
    assert.equal((await f.call("PATCH","/friends",{person:"Ji",name:"Jay"})).code,200);
    assert.equal((await f.call("GET","/balances")).body.balances.find(b=>b.person==="Jay").archived,true);
    assert.equal(f.state.archive.Ji,undefined);
    assert.equal((await f.call("POST","/friends/restore",{person:"Jay"})).code,200);
    assert.ok((await f.call("GET","/friends")).body.friends.includes("Jay"));
});

test("migration failure is isolated, retries, and concurrent financial writes are rejected safely",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    f.failMigration(true);
    assert.equal((await f.call("GET","/balances")).code,500);
    await f.notify.ensureSchema(); // independent existing migration
    f.failMigration(false);
    assert.equal((await f.call("GET","/balances")).code,200);
    assert.equal(f.migrations,2);
    f.lockBusy(true);
    assert.equal((await f.call("DELETE","/friends",{person:"Ji"})).code,409);
    assert.deepEqual(f.state,before);
    f.lockBusy(false);
    assert.equal((await f.call("DELETE","/friends",{person:"Ji"})).code,200);
});

test("all friend APIs require the main access key and don't allow the scheduler credential",()=>{
    const src=fs.readFileSync(__dirname+"/index.js","utf8");
    const start=src.lastIndexOf('app.use((req, res, next) => {',src.indexOf('const action = req.path.match'));
    let auth;
    new Function("app",src.slice(start,src.indexOf("// GOOGLE OAUTH",start)))({use(fn){auth=fn;}});
    const oldKey=process.env.MOBILE_DEV_KEY,oldCron=process.env.CRON_SECRET;
    process.env.MOBILE_DEV_KEY="test-key";process.env.CRON_SECRET="test-cron";
    try{
        for(const [method,path] of [["GET","/friends"],["GET","/balances"],["PATCH","/friends"],["DELETE","/friends"],["POST","/friends/restore"]]){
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

test("renaming a participant invalidates existing split edit versions",()=>{
    const src=fs.readFileSync(__dirname+"/index.js","utf8");
    const version=new Function("crypto",src.slice(src.indexOf("function splitVersion("),src.indexOf("function splitSummary("))+"return splitVersion;")(crypto);
    const shares=[{id:"1",person:"Ji",owed_amount:"11.25"}];
    assert.notEqual(version(shares),version([{...shares[0],person:"Jay"}]));
    assert.notEqual(version(shares),version([{...shares[0],owed_amount:"11.30"}]));
    assert.equal(version(shares),version(structuredClone(shares)));
});

test("restore skips balance aggregation and financial locks, is idempotent and bounds archive contention",async()=>{
    const f=fixture();
    f.schemaReady(true);
    f.state.archive.Ji={owed:"1125",repaid:"1125"};
    const original=structuredClone(f.state);
    f.lockBusy(true);
    f.archiveBusy(true);
    assert.equal((await f.call("POST","/friends/restore",{person:"Ji"})).code,409);
    assert.deepEqual(f.state,original);
    f.archiveBusy(false);
    for(let i=0;i<2;i++){
        assert.equal((await f.call("POST","/friends/restore",{person:"Ji"})).code,200);
    }
    assert.equal(f.state.archive.Ji,undefined);
    assert.deepEqual(f.state.shares,original.shares);
    assert.deepEqual(f.state.settlements,original.settlements);
    assert.equal(f.migrations,0);
    assert.ok(f.queries.some(q=>q.startsWith("SET LOCAL lock_timeout")));
    assert.ok(!f.queries.some(q=>q.startsWith("LOCK TABLE")||q.startsWith("WITH owed AS")));
    assert.equal((await f.call("POST","/friends/restore",{person:""})).code,400);
});
