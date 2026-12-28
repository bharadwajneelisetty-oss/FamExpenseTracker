"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const crypto=require("node:crypto");
const vaultHash="a".repeat(64);
const {makeReport,normalizeMerchant,validMerchant,validPeriod,crc32}=require("./dataTools");
const install=require("./finalFeatures");
const row={transaction_id:"=malicious",date_ist:"2026-12-28 09:00:00",type:"DEBIT",entry_source:"GMAIL",person:"Shop & Sons",category:"Food",amount:"12.50",friends_share:"2.50",personal_amount:"10.00",reason:'=HYPERLINK("https://example.invalid")'};
test("CSV protects formula-looking text, quotes values, and preserves numeric fields",()=>{
    const r=makeReport([row],"csv","2026-12"),s=Buffer.from(r.base64,"base64").toString();
    assert.equal(r.count,1);assert.equal(r.filename,"FamExpense-2026-12.csv");
    assert.ok(s.startsWith("\uFEFF"));assert.match(s,/"'=malicious"/);
    assert.match(s,/"'=HYPERLINK\(""https:\/\/example.invalid""\)"/);
    assert.match(s,/12\.50,2\.50,10\.00/);
});
test("Excel workbook is a valid stored ZIP with checked CRCs, numeric cells and no formula cells",()=>{
    const b=Buffer.from(makeReport([row],"xlsx","all").base64,"base64");
    const entries=new Map();let p=0;
    while(b.readUInt32LE(p)===0x04034b50){
        const size=b.readUInt32LE(p+18),nameLen=b.readUInt16LE(p+26),start=p+30+nameLen;
        const n=b.subarray(p+30,start).toString(),data=b.subarray(start,start+size);
        assert.equal(crc32(data),b.readUInt32LE(p+14));entries.set(n,data.toString());p=start+size;
    }
    assert.equal(b.readUInt32LE(p),0x02014b50);assert.equal(entries.size,5);
    const sheet=entries.get("xl/worksheets/sheet1.xml");
    assert.match(sheet,/Shop &amp; Sons/);assert.match(sheet,/t="inlineStr"/);assert.match(sheet,/<c r="G2"><v>12.5<\/v>/);assert.doesNotMatch(sheet,/<f[ >]/);
    assert.equal(b.readUInt32LE(b.length-22),0x06054b50);
});
test("merchant matching is explicit, case/whitespace-insensitive, no substring matching",()=>{
    assert.equal(normalizeMerchant("  College   Canteen "),"college canteen");
    assert.notEqual(normalizeMerchant("Canteen"),normalizeMerchant("College Canteen"));
    assert.equal(validMerchant("a\nb"),false);
    for(const x of ["2026-13","2026-00","2026","",undefined])assert.equal(validPeriod(x),false);
    assert.ok(validPeriod("all"));assert.ok(validPeriod("2026-12"));
});
function fixture(){
    let state={credits:{},deleted:{a:true,h:true},trash:{
        a:{hidden:false,snapshot:{transaction_id:"a",amount:"9.00",edit_version:1},shares:[{transaction_id:"a",person:"Friend",owed_amount:"3"}]},
        h:{hidden:true,snapshot:{transaction_id:"h",amount:"6.00",hidden:true},shares:[]},
        old:{hidden:false,expired:true,snapshot:{transaction_id:"old"},shares:[]}
    },shares:[],rules:{}};
    let fail=false,queries=[];
    const app={},routes={};
    for(const m of ["get","post","patch","put","delete"])app[m]=(p,h)=>routes[m.toUpperCase()+" "+p]=h;
    const rows=a=>({rows:structuredClone(a),rowCount:a.length});
    function run(db,sql,args=[]){
        const q=sql.trim().replace(/\s+/g," ");queries.push(q);
        const [a,b,c]=args;
        if(q.startsWith("ALTER TABLE transactions")||q.startsWith("SET LOCAL"))return {};
        if(q.startsWith("SELECT to_regclass"))return rows([{ready:true}]);
        if(q.startsWith("SELECT password_hash FROM hidden_vault"))return rows([{password_hash:vaultHash}]);
        if(q.startsWith("SELECT pg_try_advisory_xact_lock"))return rows([{acquired:true}]);
        if(q.startsWith("SELECT transaction_id,snapshot->>")){assert.match(q,/WHERE hidden=\$1 AND deleted_at>now\(\)-interval '30 days'/);return rows(Object.values(db.trash).filter(t=>t.hidden===a&&!t.expired).map(t=>t.snapshot));}
        if(q.startsWith("SELECT snapshot,shares FROM transaction_trash")){assert.match(q,/hidden=\$2 AND deleted_at>now\(\)-interval '30 days' FOR UPDATE/);const t=db.trash[a];return rows(t&&!t.expired&&t.hidden===b?[t]:[]);}
        if(q.startsWith("INSERT INTO transactions SELECT (jsonb_populate_record")){assert.ok(db.trash[a]);if(db.credits[a])throw Object.assign(Error("duplicate"),{code:"23505"});db.credits[a]={...db.trash[a].snapshot,edit_version:(db.trash[a].snapshot.edit_version||0)+1};return {};}
        if(q.startsWith("INSERT INTO expense_shares SELECT r.*")){if(fail)throw Error("mock split save failed");db.shares.push(...db.trash[a].shares);return {};}
        if(q.startsWith("DELETE FROM transaction_trash WHERE transaction_id=")){delete db.trash[a];return {};}
        if(q.startsWith("DELETE FROM deleted_transactions")){delete db.deleted[a];return {};}
        if(q.startsWith("DELETE FROM transaction_trash WHERE deleted_at")){for(const [id,t] of Object.entries(db.trash))if(t.expired)delete db.trash[id];return {};}
        if(q.startsWith("INSERT INTO category_rules")){db.rules[a]={merchant_key:a,merchant:b,category:c};return rows([db.rules[a]]);}
        if(q.startsWith("DELETE FROM category_rules")){delete db.rules[a];return {};}
        if(q.startsWith("SELECT merchant_key"))return rows(Object.values(db.rules));
        if(q.startsWith("SELECT t.transaction_id,to_char")){assert.match(q,/WHERE NOT t.hidden/);assert.match(q,/Asia\/Kolkata/);return rows([row]);}
        if(q.startsWith("WITH items AS")){assert.match(q,/FILTER\(WHERE NOT hidden\)/);assert.match(q,/COALESCE\(t.hidden,p.source_transaction_id IS NOT NULL\)/);return rows([{owed:"15",repaid:"5",balance:"10",items:[{kind:"split",id:"1",amount:"10"}]}]);}
        throw Error("Unexpected SQL "+q);
    }
    const pool={async query(q,a){return run(state,q,a)},async connect(){let tx;return {async query(q,a){
        if(q==="BEGIN"){tx=structuredClone(state);return {};}if(q==="COMMIT"){state=tx;tx=null;return {};}if(q==="ROLLBACK"){tx=null;return {};}assert.ok(tx);return run(tx,q,a);
    },release(){}}}};
    const notify=install(app,pool);
    async function call(method,path,{body={},query={},id="a",token}={}){
        const res={code:200,body:null,status(n){this.code=n;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;}};
        await routes[method+" "+path]({body,query,params:{id},get:k=>k==="x-hidden-token"?token:undefined},res);return res;
    }
    return {call,notify,get state(){return state},get queries(){return queries},fail(v){fail=v}};
}
test("visible export route excludes private details and validates parameters",async()=>{
    const f=fixture();
    assert.equal((await f.call("GET","/exports",{query:{month:"all",format:"xlsx"}})).body.count,1);
    assert.equal((await f.call("GET","/exports",{query:{month:"all",format:"exe"}})).code,400);
});
test("rule management creates, updates and removes normalized exact recipient rules",async()=>{
    const f=fixture();
    assert.equal((await f.call("PUT","/category-rules",{body:{merchant:"  SHOP ",category:"Food"}})).code,200);
    assert.equal((await f.notify.categoryRules()).get("shop"),"Food");
    assert.equal((await f.call("PUT","/category-rules",{body:{merchant:"shop",category:"Travel"}})).code,200);
    assert.equal(Object.keys(f.state.rules).length,1);assert.equal(f.state.rules.shop.category,"Travel");
    assert.equal((await f.call("PUT","/category-rules",{body:{merchant:"shop",category:"INVALID"}})).code,400);
    assert.equal((await f.call("DELETE","/category-rules",{body:{merchant:"SHOP"}})).code,200);
    assert.equal((await f.notify.categoryRules()).size,0);
});
test("friend statement returns full totals without private individual details",async()=>{
    const f=fixture();const r=await f.call("GET","/friends/statement",{query:{person:"Friend"}});
    assert.equal(r.code,200);assert.equal(r.body.balance,"10");assert.equal(r.body.items.length,1);
    assert.equal((await f.call("GET","/friends/statement")).code,400);
});
test("trash restores complete visible transaction and shares, removes tombstone only after success",async()=>{
    const f=fixture();
    const list=await f.call("GET","/trash");assert.deepEqual(list.body.transactions.map(t=>t.transaction_id),["a"]);
    const before=structuredClone(f.state);f.fail(true);
    assert.equal((await f.call("POST","/trash/:id/restore")).code,500);assert.deepEqual(f.state,before);
    f.fail(false);assert.equal((await f.call("POST","/trash/:id/restore")).code,200);
    assert.equal(f.state.credits.a.edit_version,2);assert.deepEqual(f.state.shares,before.trash.a.shares);
    assert.equal(f.state.trash.a,undefined);assert.equal(f.state.deleted.a,undefined);
});
test("expired and hidden records cannot be recovered through ordinary endpoint; prune retains tombstones",async()=>{
    const f=fixture();
    assert.equal((await f.call("GET","/trash",{query:{hidden:"true"}})).code,401);
    assert.equal((await f.call("POST","/trash/:id/restore",{id:"h",body:{hidden:true}})).code,401);
    assert.equal((await f.call("POST","/trash/:id/restore",{id:"h"})).code,404);
    assert.equal((await f.call("POST","/trash/:id/restore",{id:"old"})).code,404);
    f.state.deleted.old=true;await f.notify.pruneTrash();
    assert.equal(f.state.trash.old,undefined);assert.equal(f.state.deleted.old,true);
    assert.ok(f.state.trash.h);
});
test("valid vault token can recover a hidden payment without making it visible",async()=>{
    const f=fixture(),payload="hidden-v1."+(Date.now()+120000)+"."+"a".repeat(32);
    const token=payload+"."+crypto.createHmac("sha256",Buffer.from(vaultHash,"hex")).update(payload).digest("hex");
    assert.deepEqual((await f.call("GET","/trash",{query:{hidden:"true"},token})).body.transactions.map(t=>t.transaction_id),["h"]);
    const r=await f.call("POST","/trash/:id/restore",{id:"h",body:{hidden:true},token});
    assert.equal(r.code,200);assert.equal(f.state.credits.h.hidden,true);
    assert.equal(f.state.trash.h,undefined);assert.equal(f.state.deleted.h,undefined);
});
test("new endpoints require the main key; scheduled credential only works for sync",()=>{
    const src=fs.readFileSync(__dirname+"/index.js","utf8"),start=src.lastIndexOf("app.use((req, res, next) => {",src.indexOf("const action = req.path.match"));
    let auth;new Function("app",src.slice(start,src.indexOf("// GOOGLE OAUTH",start)))({use(fn){auth=fn}});
    const key=process.env.MOBILE_DEV_KEY,cron=process.env.CRON_SECRET;
    process.env.MOBILE_DEV_KEY="private";process.env.CRON_SECRET="scheduled";
    try{for(const [method,path] of [["GET","/exports"],["GET","/trash"],["POST","/trash/a/restore"],["GET","/friends/statement"],["GET","/category-rules"],["PUT","/category-rules"],["DELETE","/category-rules"]]){
        for(const n of [undefined,"private"]){let code;auth({method,path,get:k=>k==="x-dev-key"?n:"Bearer scheduled"},{status(v){code=v;return this;},send(){}},()=>code=200);assert.equal(code,n?200:401);}
    }}finally{if(key===undefined)delete process.env.MOBILE_DEV_KEY;else process.env.MOBILE_DEV_KEY=key;if(cron===undefined)delete process.env.CRON_SECRET;else process.env.CRON_SECRET=cron;}
});
