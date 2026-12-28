"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const install=require("./finalFeatures");
const date="2024-06-01T09:00:00.000Z";
function fixture(){
    let state={
        shares:[{person:"Jay",owed_amount:"100.00"}],
        settlements:[
            {id:"1",person:"Jay",amount:"10.00",note:"cash in hand",occurred_at:date,source_transaction_id:null},
            {id:"2",person:"Jay",amount:"20.00",note:"matched",occurred_at:date,source_transaction_id:"g1"},
            {id:"3",person:"Jay",amount:"5.00",note:"cash receipt",occurred_at:date,source_transaction_id:"c1"},
            {id:"4",person:"Jay",amount:"5.00",note:"private",occurred_at:date,source_transaction_id:"h1"},
            {id:"5",person:"Other",amount:"15.00",note:"other",occurred_at:date,source_transaction_id:null}
        ],
        credits:Object.fromEntries([["g1","GMAIL","20.00",false],["c1","CASH","5.00",false],["h1","GMAIL","5.00",true]].map(([id,entry_source,amount,hidden])=>[id,{transaction_id:id,type:"CREDIT",entry_source,amount,person:"Sender",occurred_at:date,reason:"Repayment",hidden,original_import:null,edit_version:0}]))
    };
    let fail=false,busy=false,staleAfterLock=false;
    const queries=[],routes={};
    const app={};for(const method of ["get","post","patch","put","delete"])app[method]=(p,h)=>routes[method.toUpperCase()+" "+p]=h;
    const rows=arr=>({rows:structuredClone(arr),rowCount:arr.length});
    function run(db,sql,args=[]){
        const q=sql.trim().replace(/\s+/g," ");queries.push(q);
        const [a,b]=args;
        if(q.startsWith("ALTER TABLE transactions")||q.startsWith("SET LOCAL lock_timeout"))return {};
        if(q.startsWith("SELECT p.id::text")){
            assert.match(q,/p.person=\$1 AND \(p.source_transaction_id IS NULL OR \(t.transaction_id IS NOT NULL AND NOT t.hidden\)\)/);
            return rows(db.settlements.filter(r=>r.person===a&&(!r.source_transaction_id||db.credits[r.source_transaction_id]&&!db.credits[r.source_transaction_id].hidden)).map(r=>({...r,entry_source:db.credits[r.source_transaction_id]?.entry_source??null})));
        }
        if(q.startsWith("SELECT id::text,person,amount::text,source_transaction_id")){
            const r=db.settlements.find(r=>r.id===a);
            if(q.endsWith("FOR UPDATE")&&staleAfterLock&&r)return rows([{...r,amount:"99.00"}]);
            return rows(r?[r]:[]);
        }
        if(q.startsWith("SELECT transaction_id,type,amount::text,hidden")){
            assert.match(q,/FOR UPDATE NOWAIT$/);
            return rows(db.credits[a]?[db.credits[a]]:[]);
        }
        if(q.startsWith("LOCK TABLE")){
            assert.match(q,/NOWAIT$/);
            if(busy)throw Object.assign(Error("busy"),{code:"55P03"});
            return {};
        }
        if(q.startsWith("SELECT GREATEST")){
            assert.match(q,/SUM\(owed_amount\).*SUM\(amount\)/);
            const owed=db.shares.filter(r=>r.person===a).reduce((n,r)=>n+Number(r.owed_amount),0);
            const repaid=db.settlements.filter(r=>r.person===a).reduce((n,r)=>n+Number(r.amount),0);
            return rows([{max_amount:Math.max(Number(b),Number(b)+owed-repaid).toFixed(2)}]);
        }
        if(q.startsWith("UPDATE transactions SET original_import=")){
            assert.match(q,/original_import IS NULL/);
            assert.match(q,/edit_version=edit_version\+1/);
            const r=db.credits[a];assert.ok(r&&!r.hidden&&r.type==="CREDIT");
            if(r.entry_source==="GMAIL"&&!r.original_import)r.original_import={amount:r.amount,person:r.person,occurred_at:r.occurred_at,type:r.type};
            r.amount=Number(b).toFixed(2);r.edit_version++;
            return rows([{transaction_id:a}]);
        }
        if(q.startsWith("UPDATE settlements SET amount=")){
            if(fail)throw Error("mock second write failure");
            const r=db.settlements.find(r=>r.id===a);assert.ok(r);
            r.amount=Number(b).toFixed(2);
            return rows([{id:r.id,person:r.person,amount:r.amount}]);
        }
        throw Error("unexpected SQL "+q);
    }
    const pool={async query(q,a){return run(state,q,a)},async connect(){
        let tx;
        return {async query(q,a){
            if(q==="BEGIN"){tx=structuredClone(state);return {};}
            if(q==="COMMIT"){state=tx;tx=null;return {};}
            if(q==="ROLLBACK"){tx=null;return {};}
            assert.ok(tx);return run(tx,q,a);
        },release(){}};
    }};
    install(app,pool);
    async function call(method,path,body={},id="1",person="Jay"){
        const res={code:200,body:null,status(n){this.code=n;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;}};
        await routes[method+" "+path]({body,params:{id},query:{person}},res);
        return res;
    }
    const edit=(id,amount,overrides={})=>{
        const r=state.settlements.find(r=>r.id===id);
        return call("PATCH","/settlements/:id",{person:r?.person??"Jay",amount,expectedAmount:r?.amount??"1.00",expectedSource:r?.source_transaction_id??null,...overrides},id);
    };
    const repaid=()=>state.settlements.filter(r=>r.person==="Jay").reduce((n,r)=>n+Number(r.amount),0);
    return {call,edit,queries,repaid,get state(){return state},fail(v){fail=v},busy(v){busy=v},stale(v){staleAfterLock=v}};
}

test("repayment history includes individual manual and linked rows but excludes hidden credit details",async()=>{
    const f=fixture(),r=await f.call("GET","/settlements");
    assert.equal(r.code,200);assert.deepEqual(r.body.repayments.map(x=>x.id),["1","2","3"]);
    assert.equal(r.body.repayments[1].entry_source,"GMAIL");
    assert.equal(r.body.repayments[2].entry_source,"CASH");
    assert.equal((await f.call("GET","/settlements",{},"1","")).code,400);
});
test("manual repayment correction changes only one record and recalculates repaid total",async()=>{
    const f=fixture(),before=structuredClone(f.state),r=await f.edit("1","12.25");
    assert.equal(r.code,200);assert.equal(r.body.amount,"12.25");assert.equal(r.body.previousAmount,"10.00");assert.equal(r.body.linked,false);
    assert.deepEqual(f.state.settlements[0],{...before.settlements[0],amount:"12.25"});
    assert.deepEqual(f.state.settlements.slice(1),before.settlements.slice(1));
    assert.deepEqual(f.state.credits,before.credits);assert.equal(f.repaid(),42.25);
});
test("linked Gmail correction keeps repayment and credit equal and preserves initial import",async()=>{
    const f=fixture(),before=structuredClone(f.state),r=await f.edit("2","15.50");
    assert.equal(r.code,200);assert.equal(r.body.linked,true);
    const original={amount:"20.00",person:"Sender",occurred_at:date,type:"CREDIT"};
    assert.deepEqual(f.state.credits.g1,{...before.credits.g1,amount:"15.50",original_import:original,edit_version:1});
    assert.deepEqual(f.state.settlements[1],{...before.settlements[1],amount:"15.50"});assert.equal(f.repaid(),35.5);
    assert.equal((await f.edit("2","19.50")).code,200);assert.deepEqual(f.state.credits.g1.original_import,original);
    assert.equal(f.state.credits.g1.edit_version,2);
    assert.ok(f.queries.findIndex(q=>q.includes("WHERE transaction_id=$1 FOR UPDATE NOWAIT"))<f.queries.findIndex(q=>q.startsWith("LOCK TABLE")));
});
test("linked cash correction keeps source and date unchanged without inventing a Gmail snapshot",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    assert.equal((await f.edit("3","7.25")).code,200);
    assert.deepEqual(f.state.credits.c1,{...before.credits.c1,amount:"7.25",edit_version:1});assert.equal(f.state.settlements[2].amount,"7.25");
});
test("rejects invalid, stale, hidden and missing records without mutation",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    for(const amount of ["0","-1","1.001","1e3","",12.5,"9999999999999"])assert.equal((await f.edit("1",amount)).code,400);
    assert.equal((await f.edit("1","10.50",{expectedAmount:"9.00"})).code,409);
    assert.equal((await f.edit("1","10.50",{person:"Wrong"})).code,409);
    assert.equal((await f.edit("1","10.50",{expectedSource:"g1"})).code,409);
    assert.equal((await f.edit("4","6")).code,404);
    assert.equal((await f.edit("99","6")).code,404);
    f.stale(true);assert.equal((await f.edit("1","11")).code,409);
    assert.deepEqual(f.state,before);
});
test("rejects overpayment increases and permits reduction of an existing overpayment",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    assert.equal((await f.edit("1","70.01")).code,400);
    assert.deepEqual(f.state,before);
    assert.equal((await f.edit("1","70")).code,200);assert.equal(f.repaid(),100);
    f.state.shares[0].owed_amount="90";
    assert.equal((await f.edit("1","71")).code,400);
    assert.equal((await f.edit("1","60")).code,200);assert.equal(f.repaid(),90);
});
test("busy locks and second-write failure leave the linked repayment and credit unchanged",async()=>{
    const f=fixture(),before=structuredClone(f.state);
    f.busy(true);assert.equal((await f.edit("2","21")).code,409);
    assert.deepEqual(f.state,before);f.busy(false);
    f.fail(true);assert.equal((await f.edit("2","21")).code,500);
    assert.deepEqual(f.state,before);f.fail(false);
    assert.equal((await f.edit("2","21")).code,200);
});
test("repayment APIs require the main key, not the scheduler credential",()=>{
    const src=fs.readFileSync(__dirname+"/index.js","utf8");
    const start=src.lastIndexOf("app.use((req, res, next) => {",src.indexOf("const action = req.path.match"));
    let auth;new Function("app",src.slice(start,src.indexOf("// GOOGLE OAUTH",start)))({use(fn){auth=fn}});
    const oldKey=process.env.MOBILE_DEV_KEY,oldCron=process.env.CRON_SECRET;
    process.env.MOBILE_DEV_KEY="test-key";process.env.CRON_SECRET="test-cron";
    try{
        for(const [method,path] of [["GET","/settlements"],["PATCH","/settlements/2"]])
            for(const key of [undefined,"wrong","test-key"]){
                let code;
                auth({method,path,get:n=>n==="x-dev-key"?key:n==="authorization"?"Bearer test-cron":undefined},{status(n){code=n;return this;},send(){},json(){}},()=>code=200);
                assert.equal(code,key==="test-key"?200:401);
            }
    }finally{
        if(oldKey===undefined)delete process.env.MOBILE_DEV_KEY;else process.env.MOBILE_DEV_KEY=oldKey;
        if(oldCron===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=oldCron;
    }
});
test("ordinary requests have a bounded wait, abort locally, and do not retry uncertain writes",async()=>{
    const s=fs.readFileSync(__dirname+"/../mobile/FinanceAppGreen.js","utf8");
    let fire,ms,cleared=0,calls=0,signal;
    const request=new Function("fetch","setTimeout","clearTimeout","AbortController",s.slice(s.indexOf("async function request"),s.indexOf("export default function FinanceApp"))+"return request;")(
        async(url,opts)=>{calls++;signal=opts.signal;return new Promise(()=>{});},
        (cb,t)=>{fire=cb;ms=t;return 1;},()=>{cleared++;},AbortController
    );
    const p=request("/api","key","/friends/restore","POST",{person:"Jay"});
    assert.equal(ms,20000);fire();
    await assert.rejects(p,e=>e.code==="REQUEST_TIMEOUT"&&e.message.includes("may already have been saved"));
    assert.equal(signal.aborted,true);assert.equal(cleared,1);assert.equal(calls,1);
    const sync=request("/api","key","/sync","POST");assert.equal(ms,120000);fire();
    await assert.rejects(sync,e=>e.code==="REQUEST_TIMEOUT");assert.equal(calls,2);
});
