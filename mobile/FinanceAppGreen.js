import React,{useState,useEffect,useMemo,useRef,useCallback} from "react";
import {Image,View,Text,TextInput,Pressable,ScrollView,FlatList,Modal,Switch,
  ActivityIndicator,StyleSheet,Platform,StatusBar,AppState,Linking,useWindowDimensions} from "react-native";
import * as SecureStore from "expo-secure-store";
import Constants from "expo-constants";
import {Ionicons} from "@expo/vector-icons";
import {SafeAreaProvider,SafeAreaView} from "react-native-safe-area-context";
const {splitAmounts}=require("./splitAmounts");

const C={bg:"#0B1412",card:"#121F1A",ink:"#F0F6F3",muted:"#91A29A",line:"#25352F",
  accent:"#2DD184",accentText:"#081910",accentSoft:"#163B2D",green:"#36D990",
  dark:"#14241E",mint:"#133D2B",red:"#FF9686",danger:"#A3382D",
  amber:"#FFB64D",white:"#F0F6F3"};
const categories=["Food","Travel","Shopping","Education","Health","Bills","Entertainment","Other"];
const icons={Food:"restaurant-outline",Travel:"car-outline",Shopping:"bag-handle-outline",
  Education:"school-outline",Health:"medical-outline",Bills:"receipt-outline",
  Entertainment:"game-controller-outline",Other:"ellipsis-horizontal",Uncategorized:"card-outline"};
const pages=[["Overview","grid-outline"],["Transactions","swap-horizontal-outline"],["Friends","people-outline"],
  ["Budgets","wallet-outline"],["Settings","settings-outline"]];
const web=Platform.OS==="web";
const money=n=>"₹"+Number(n||0).toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2});
const monthOf=d=>{const p=new Intl.DateTimeFormat("en-IN",{year:"numeric",month:"2-digit",timeZone:"Asia/Kolkata"}).formatToParts(new Date(d));
  return p.find(x=>x.type==="year").value+"-"+p.find(x=>x.type==="month").value;};
const monthName=m=>m==="all"?"All months":new Date(m+"-01T12:00:00Z").toLocaleDateString("en-IN",{month:"long",year:"numeric",timeZone:"Asia/Kolkata"});
const shift=(m,n)=>{const [y,v]=m.split("-").map(Number);return new Date(Date.UTC(y,v-1+n,1,12)).toISOString().slice(0,7);};
const dateLabel=d=>new Date(d).toLocaleString("en-IN",{day:"numeric",month:"short",hour:"numeric",minute:"2-digit",timeZone:"Asia/Kolkata"});
const sum=(rows,f)=>rows.reduce((t,r)=>t+Number(f(r)||0),0);
const personal=t=>Number(t.personal_amount??t.amount);
const syncDate=value=>value?new Date(value).toLocaleString("en-IN",{day:"numeric",month:"short",hour:"numeric",minute:"2-digit",timeZone:"Asia/Kolkata"})+" IST":"Not recorded";
const syncStates={
  healthy:{title:"Gmail connected",color:C.green,icon:"checkmark-circle-outline",detail:"The last Gmail import completed successfully."},
  syncing:{title:"Sync in progress",color:C.accent,icon:"sync-outline",detail:"Checking Gmail for new payments."},
  authentication_failed:{title:"Reconnect Gmail",color:C.red,icon:"alert-circle-outline",detail:"Google rejected the saved authorization. New payments will not import until Gmail is reconnected."},
  configuration_missing:{title:"Gmail setup required",color:C.red,icon:"alert-circle-outline",detail:"One or more Google OAuth credentials are missing or invalid."},
  failed:{title:"Last sync failed",color:C.red,icon:"alert-circle-outline",detail:"Try syncing again. If the problem continues, check your backend logs."},
  overdue:{title:"Sync overdue",color:C.amber,icon:"time-outline",detail:"A successful import or automatic sync is overdue. Check the backend schedule."},
  unknown:{title:"Waiting for first sync",color:C.muted,icon:"time-outline",detail:"No Gmail synchronization result has been recorded yet."},
  unavailable:{title:"Health status unavailable",color:C.amber,icon:"cloud-offline-outline",detail:"The health endpoint could not be reached. Any timestamps shown are last known values."}
};
const syncWarnings=new Set(["authentication_failed","configuration_missing","failed","overdue"]);
const validAmount=s=>/^\d{1,12}(\.\d{1,2})?$/.test(String(s).trim())&&Number(s)>0;

const sourceLabel=t=>t.entry_source==="CASH"?"Cash":"FamApp";
function istInput(value){
  const date=new Date(new Date(value).getTime()+330*60000).toISOString();
  return {date:date.slice(0,10),time:date.slice(11,16)};
}
function fromIst(date,time){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{2}:\d{2}$/.test(time))return null;
  const d=new Date(date+"T"+time+":00+05:30");
  if(!Number.isFinite(d.getTime()))return null;
  const parts=istInput(d);
  if(parts.date!==date||parts.time!==time||d.getTime()>Date.now()+300000||+date.slice(0,4)<1900)return null;
  return d.toISOString();
}
// Stable for a form's lifetime so retrying a timed-out save cannot add it twice.
function cashEntryId(){
  const part=()=>Math.floor(Math.random()*0x100000000).toString(36).padStart(7,"0");
  return "cash-"+Date.now().toString(36)+part()+part()+part();
}

function BrandMark({size=47}){
  return <View style={[S.brandMark,{width:size,height:size,borderRadius:size*.29,overflow:"hidden"}]}>
    <Image accessible accessibilityLabel="FamExpenseTracker ledger logo" source={require("./ledger-logo.webp")} resizeMode="cover" style={{width:size*1.16,height:size*1.16,flexShrink:0}}/>
  </View>;
}
function Icon({name,size=20,color=C.accent}){return <Ionicons name={name} size={size} color={color}/>;}
function Txt({children,style,...props}){return <Text style={[S.text,style]} {...props}>{children}</Text>;}
function Button({title,onPress,icon,secondary=false,danger=false,disabled=false,style}){
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}
    style={({pressed})=>[S.button,secondary&&S.secondary,danger&&S.danger,disabled&&{opacity:.45},pressed&&{opacity:.8},style]}>
    {icon&&<Icon name={icon} color={secondary?C.accent:danger?C.white:C.accentText}/>}
    <Txt style={{fontWeight:"700",color:secondary?C.accent:danger?C.white:C.accentText,textAlign:"center"}}>{title}</Txt>
  </Pressable>;
}
function Chip({title,selected,onPress}){return <Pressable accessibilityRole="button" accessibilityState={{selected}} onPress={onPress} style={[S.chip,selected&&S.chipOn]}>
  <Txt style={{fontSize:13,fontWeight:selected?"700":"500",color:selected?C.accentText:C.muted}}>{title}</Txt></Pressable>;}
function Card({children,style}){return <View style={[S.card,style]}>{children}</View>;}
function Heading({title,sub,action,onPress}){return <View style={S.sectionHead}>
  <View style={{flex:1}}><Txt style={S.h2}>{title}</Txt>{sub&&<Txt style={S.muted}>{sub}</Txt>}</View>
  {action&&<Pressable onPress={onPress} style={{paddingVertical:8}}><Txt style={S.link}>{action}</Txt></Pressable>}</View>;}
function Field({label,...props}){return <View style={{gap:6}}>{label&&<Txt style={S.label}>{label}</Txt>}
  <TextInput placeholderTextColor="#91A29A" selectionColor={C.accent} style={S.input} {...props}/></View>;}
function Empty({icon="checkmark-circle-outline",title,body}){return <Card style={{alignItems:"center",padding:28,gap:8}}>
  <Icon name={icon} size={32}/><Txt style={S.h3}>{title}</Txt><Txt style={[S.muted,{textAlign:"center"}]}>{body}</Txt></Card>;}
function ErrorLine({text}){return text?<Txt style={S.error}>{text}</Txt>:null;}
function Period({month,setMonth,all=false}){
  const actual=month==="all"?monthOf(new Date()):month;
  return <View style={[S.row,{justifyContent:"space-between",gap:8}]}>
    <Pressable accessibilityLabel="Previous month" onPress={()=>setMonth(shift(actual,-1))} style={S.iconButton}><Icon name="chevron-back"/></Pressable>
    <Pressable onPress={()=>setMonth(monthOf(new Date()))} style={{flex:1,alignItems:"center",padding:8}}><Txt style={S.label}>{monthName(month)}</Txt></Pressable>
    <Pressable accessibilityLabel="Next month" onPress={()=>setMonth(shift(actual,1))} style={S.iconButton}><Icon name="chevron-forward"/></Pressable>
    {all&&<Chip title="All" selected={month==="all"} onPress={()=>setMonth(month==="all"?monthOf(new Date()):"all")}/>}
  </View>;
}
function TxRow({item,onPress}){
  const debit=item.type==="DEBIT",shared=debit&&Number(item.friends_share)>0;
  return <Pressable onPress={()=>onPress(item)} style={({pressed})=>[S.tx,pressed&&{backgroundColor:C.bg}]}>
    <View style={[S.avatar,{backgroundColor:debit?C.accentSoft:C.mint}]}><Icon name={debit?(icons[item.category]||"card-outline"):"arrow-down-outline"} color={debit?C.accent:C.green}/></View>
    <View style={{flex:1,minWidth:0,gap:3}}>
      <Txt numberOfLines={1} style={S.label}>{item.reason||item.person||"Transaction"}</Txt>
      <Txt numberOfLines={1} style={S.muted}>{item.hidden?"Hidden · ":""}{sourceLabel(item)} · {debit?(item.category||"Uncategorized"):"Received"} · {dateLabel(item.occurred_at)}</Txt>
    </View>
    <View style={{alignItems:"flex-end",gap:3,maxWidth:"44%"}}>
      <Txt style={{fontWeight:"700",color:debit?C.ink:C.green}}>{debit?"−":"+"}{money(item.amount)}</Txt>
      {shared&&<Txt style={S.muted}>Mine {money(personal(item))}</Txt>}
    </View><Icon name="chevron-forward" size={16} color="#91A29A"/>
  </Pressable>;
}
function Dialog({title,sub,close,busy,children}){
  return <Modal visible transparent animationType="fade" onRequestClose={()=>!busy&&close()}>
    <View style={S.overlay}><View style={S.dialog}>
      <View style={S.sectionHead}><View style={{flex:1}}><Txt style={S.h2}>{title}</Txt>{sub&&<Txt style={S.muted}>{sub}</Txt>}</View>
      <Pressable accessibilityLabel="Close dialog" disabled={busy} onPress={close} style={S.iconButton}><Icon name="close"/></Pressable></View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{gap:16,paddingBottom:6}}>{children}</ScrollView>
    </View></View>
  </Modal>;
}
async function request(base,key,path,method="GET",body,hiddenToken){
  const controller=typeof AbortController==="function"?new AbortController():null;
  // A sync can involve many emails; ordinary ledger operations should return promptly.
  const timeoutMs=path==="/sync"&&method==="POST"?120000:20000;
  let timer;
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>{
      const e=Error(method==="GET"?"Server is taking too long. Please refresh and try again.":
        "Server is taking too long. Refresh your data before retrying; the change may already have been saved.");
      e.code="REQUEST_TIMEOUT";reject(e);controller?.abort();
    },timeoutMs);
  });
  try{
    return await Promise.race([deadline,(async()=>{
      const res=await fetch(base+path,{method,headers:{"x-dev-key":key,"Content-Type":"application/json",...(hiddenToken?{"x-hidden-token":hiddenToken}:{})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),...(controller?{signal:controller.signal}:{})});
      const raw=await res.text();let data;try{data=JSON.parse(raw);}catch{data={message:raw};}
      if(!res.ok){const e=Error(data.message||"Request failed ("+res.status+")");e.status=res.status;throw e;}
      return data;
    })()]);
  }finally{clearTimeout(timer);}
}

export default function FinanceApp({nativeApi}){
  const base = web ? "/api" : nativeApi;
  const [key,setKey]=useState(""),[session,setSession]=useState(null),[loading,setLoading]=useState(true),[error,setError]=useState("");
  const signing=useRef(false);
  async function login(value){
    const clean=value.trim();if(!clean){setError("Enter your mobile access key.");setLoading(false);return;}
    if(signing.current)return;signing.current=true;setLoading(true);setError("");
    try{const data=await request(base,clean,"/transactions");
      if(!Array.isArray(data.transactions))throw Error("Unexpected backend response.");
      if(!web){try{await SecureStore.setItemAsync("mobile_dev_key",clean);}catch{}}
      setSession({key:clean,initial:data.transactions,hiddenSummary:data.hiddenSummary||[]});setKey("");
    }catch(e){setError(e.message==="Network request failed"?"Cannot reach your backend. Check that it is running and your phone is connected.":e.message);}
    finally{signing.current=false;setLoading(false);}
  }
  useEffect(()=>{let alive=true;(async()=>{try{const saved=web?null:await SecureStore.getItemAsync("mobile_dev_key");
    if(!alive)return;if(saved)await login(saved);else setLoading(false);}catch{if(alive)setLoading(false);}})();return()=>{alive=false;};},[]);
  async function logout(){if(!web)try{await SecureStore.deleteItemAsync("mobile_dev_key");}catch{}setSession(null);setError("");}
  return <SafeAreaProvider><SafeAreaView style={S.root}><StatusBar barStyle="light-content" backgroundColor={C.bg}/>
    {session?<Connected base={base} session={session} logout={logout}/>:<View style={S.loginWrap}>
      <Card style={{maxWidth:440,width:"100%",padding:28,gap:18}}>
        <BrandMark size={62}/>
        <Txt style={S.h1}>FamExpense</Txt><Txt style={[S.muted,{fontSize:15}]}>Independent tracker for FamApp and cash transactions.</Txt>
        <Field label="Mobile access key" placeholder="Enter your private access key" secureTextEntry value={key} onChangeText={setKey} autoCapitalize="none" autoCorrect={false}/>
        <ErrorLine text={error}/><Button title={loading?"Connecting…":"Connect"} icon="lock-closed-outline" disabled={loading} onPress={()=>login(key)}/>
        <Txt style={S.muted}>{web?"Your key stays in memory until this browser tab is refreshed.":"Your access key is stored securely on this device."}</Txt>
      </Card>
    </View>}
  </SafeAreaView></SafeAreaProvider>;
}

function Connected({base,session,logout}){
  const {width}=useWindowDimensions(),wide=width>=850;
  const [page,setPage]=useState("Overview"),[month,setMonth]=useState(monthOf(new Date()));
  const [tx,setTx]=useState(session.initial),[hiddenSummary,setHiddenSummary]=useState(session.hiddenSummary),[balances,setBalances]=useState([]),[matches,setMatches]=useState([]),
    [budget,setBudget]=useState([]),[budgetMonth,setBudgetMonth]=useState(monthOf(new Date()));
  const [search,setSearch]=useState(""),[filter,setFilter]=useState("All"),[busy,setBusy]=useState(false),
    [error,setError]=useState(""),[notice,setNotice]=useState(""),[sheet,setSheet]=useState(null),[lastSync,setLastSync]=useState(new Date()),[lastSettlement,setLastSettlement]=useState(null);
  const [vaultOpen,setVaultOpen]=useState(false);
  const [showArchivedFriends,setShowArchivedFriends]=useState(false);
  const [health,setHealth]=useState(null),[healthUnavailable,setHealthUnavailable]=useState(false);
  const [reconnectGuide,setReconnectGuide]=useState(false);
  const healthRequest=useRef(0);
  const healthStatus=healthUnavailable?"unavailable":health?.status||"unknown";
  const healthInfo=syncStates[healthStatus]||syncStates.unknown;
  const closeVault=useCallback(()=>setVaultOpen(false),[]);
  const syncing=useRef(false),requestId=useRef(0),budgetRequest=useRef(0);
  const knownIds=useRef(new Set(session.initial.map(t=>t.transaction_id)));
  const api=useCallback((path,method,body,hiddenToken)=>request(base,session.key,path,method,body,hiddenToken),[base,session.key]);
  const refreshHealth=useCallback(async()=>{
    const id=++healthRequest.current;
    try{
      const data=await api("/sync/health");
      if(!data||!Object.prototype.hasOwnProperty.call(syncStates,data.status))throw Error("Unknown health response");
      if(id===healthRequest.current){setHealth(data);setHealthUnavailable(false);}
    }catch{
      if(id===healthRequest.current)setHealthUnavailable(true);
    }
  },[api]);
  useEffect(()=>{
    refreshHealth();
    const timer=setInterval(refreshHealth,60000);
    const subscription=AppState.addEventListener("change",state=>{if(state==="active")refreshHealth();});
    return()=>{clearInterval(timer);subscription.remove();healthRequest.current++;};
  },[refreshHealth]);
  const refresh=useCallback(async()=>{
    const id=++requestId.current;
    // Each section can render when its own request completes instead of
    // being held up by a slower, unrelated endpoint.
    const jobs=await Promise.allSettled([
      api("/transactions").then(data=>{
        if(id!==requestId.current)return;
        const next=data.transactions||[];
        const added=next.filter(t=>t.entry_source!=="CASH"&&t.type==="DEBIT"&&!t.reason&&!knownIds.current.has(t.transaction_id));
        knownIds.current=new Set(next.map(t=>t.transaction_id));
        if(added.length)setNotice(added.length+" new expense"+(added.length===1?"":"s")+" to review in Transactions.");
        setTx(next);setHiddenSummary(data.hiddenSummary||[]);setLastSync(new Date());
      }),
      api("/balances").then(data=>{if(id===requestId.current)setBalances(data.balances||[]);}),
      api("/repayment-matches").then(data=>{if(id===requestId.current)setMatches(data.matches||[]);})
    ]);
    if(id===requestId.current)setError(jobs.some(j=>j.status==="rejected")?"Some data could not refresh. Your last available data is still shown.":"");
  },[api]);
  useEffect(()=>{refresh();const timer=setInterval(refresh,60000);return()=>{clearInterval(timer);requestId.current++;};},[refresh]);
  const loadBudget=useCallback(async()=>{const id=++budgetRequest.current;try{
    const r=await api("/budgets?month="+budgetMonth);if(id===budgetRequest.current)setBudget(r.budgets||[]);
  }catch(e){if(id===budgetRequest.current)setError(e.message);}},[api,budgetMonth]);
  useEffect(()=>{setBudget([]);return()=>{budgetRequest.current++;};},[budgetMonth]);
  useEffect(()=>{if(page==="Budgets")loadBudget();},[page,loadBudget,tx]);
  async function sync(){
    if(syncing.current)return;
    syncing.current=true;setBusy(true);setNotice("");setError("");
    try{const r=await api("/sync","POST");await refresh();setNotice("Synced · "+r.inserted+" new transactions");}
    catch(e){setError(e.status===409?"A Gmail sync is already running. Try again shortly.":e.message);}
    finally{await refreshHealth();syncing.current=false;setBusy(false);}
  }
  const monthly=useMemo(()=>tx.filter(t=>month==="all"||monthOf(t.occurred_at)===month),[tx,month]);
  const totalsRows=[...monthly,...hiddenSummary.filter(t=>month==="all"||t.month===month)];
  const spending=totalsRows.filter(t=>t.type==="DEBIT"),paid=sum(spending,t=>t.amount),mine=sum(spending,personal),
    received=sum(totalsRows.filter(t=>t.type==="CREDIT"),t=>t.amount),owed=sum(balances,b=>Math.max(0,Number(b.balance)));
  const totals=Object.entries(spending.reduce((acc,t)=>{const k=t.category||"Uncategorized";acc[k]=(acc[k]||0)+personal(t);return acc;},{})).sort((a,b)=>b[1]-a[1]);
  const normalActivity=monthly.filter(t=>!t.hidden);
  const review=normalActivity.filter(t=>t.type==="DEBIT"&&!t.reason?.trim());
  const visible=monthly.filter(t=>{
    if(t.hidden)return false;
    if((filter==="Cash"&&t.entry_source!=="CASH")||(filter==="FamApp"&&t.entry_source==="CASH"))return false;
    if(filter==="Paid"&&t.type!=="DEBIT"||filter==="Received"&&t.type!=="CREDIT"||filter==="Needs reason"&&(t.type!=="DEBIT"||t.reason?.trim()))return false;
    return [t.person,t.reason,t.category,t.amount,t.transaction_id,sourceLabel(t),dateLabel(t.occurred_at)].some(v=>String(v??"").toLowerCase().includes(search.trim().toLowerCase()));
  });
  function openTx(t){setSheet({kind:"detail",t});}
  function navigate(p){setPage(p);setNotice("");}
  function after(text,result,source){
    if(source.kind==="repay"||source.kind==="match"&&!source.id){
      if(result?.id)setLastSettlement({id:result.id,person:source.b?.person||source.r?.person});
    }
    if(source.kind==="undo")setLastSettlement(null);
    if(source.kind==="friend-edit"&&result?.renamed){
      setLastSettlement(old=>old?.person===result.person?{...old,person:result.newName}:old);
    }
    if(source.kind==="visibility"){
      setTx(old=>old.filter(t=>t.transaction_id!==result.transaction_id));
      if(result.hidden&&source.t){
        const t=source.t;
        setHiddenSummary(old=>[...old,{month:monthOf(t.occurred_at),type:t.type,category:t.category,amount:Number(t.amount),personal_amount:personal(t)}]);
      }
    }
    if(source.kind==="delete"){
      setTx(old=>old.filter(t=>t.transaction_id!==result.deleted));
    }
    if(source.kind==="cash"||source.kind==="edit-entry"){
      if(result?.transaction_id)knownIds.current.add(result.transaction_id);
      if(result?.occurred_at){
        setPage("Transactions");setFilter("All");setSearch("");
        if(month!=="all")setMonth(monthOf(result.occurred_at));
      }
    }
    if(source.kind==="trash"&&result?.restored)knownIds.current.add(result.restored);
    if(source.kind==="friend-restore"&&result?.archived===false)
      setBalances(old=>old.map(b=>b.person===result.person?{...b,archived:false}:b));
    setSheet(null);setNotice(text);refresh();if(page==="Budgets")loadBudget();
  }
  const top=<View style={S.top}>{!wide&&<BrandMark size={43}/>}<View style={{flex:1}}><Txt style={S.muted}>{page==="Overview"?"FamApp & cash transactions":"Your expense tracker"}</Txt><Txt style={S.h1}>{page==="Overview"?"Your finances":page}</Txt></View>
    <Pressable accessibilityLabel="Refresh data" onPress={refresh} style={S.iconButton}><Icon name="refresh-outline" size={21}/></Pressable></View>;
  function overview(){return <View style={{gap:16}}>
    <Period month={month} setMonth={setMonth} all/>
    <Button title="Add cash transaction" icon="add-circle-outline" onPress={()=>setSheet({kind:"cash"})}/>
    <View style={S.hero}>
      <View style={S.heroGlow} pointerEvents="none"/><View style={S.heroGlowSmall} pointerEvents="none"/>
      <View style={S.row}><Txt style={{color:"#A9CBB9",fontSize:14,flex:1}}>Personal spending · {monthName(month)}</Txt><View style={S.heroIcon}><Icon name="trending-down" size={21}/></View></View>
      <Txt style={[S.heroAmount,{fontSize:wide?46:37}]} adjustsFontSizeToFit numberOfLines={1}>{money(mine)}</Txt>
      <View style={S.heroDivider}/><View style={S.row}>
        <View style={{flex:1}}><Txt style={S.heroLabel}>Total paid</Txt><Txt style={S.heroValue}>{money(paid)}</Txt></View>
        <View style={{flex:1}}><Txt style={S.heroLabel}>Friends' shares</Txt><Txt style={S.heroValue}>{money(paid-mine)}</Txt></View>
      </View>
    </View>
    <View style={{flexDirection:wide?"row":"column",gap:12}}>
      <Card style={{flex:1,gap:8}}><View style={S.row}><Icon name="arrow-down-circle-outline"/><Txt style={S.muted}>Total received</Txt></View><Txt style={S.h2}>{money(received)}</Txt></Card>
      <Card style={{flex:1,gap:8}}><View style={S.row}><Icon name="people-outline"/><Txt style={S.muted}>Total friends owe you · All time</Txt></View><Txt style={S.h2}>{money(owed)}</Txt></Card>
    </View>
    {review.length>0&&<Pressable accessibilityRole="button" onPress={()=>{setFilter("Needs reason");setSearch("");navigate("Transactions");}} style={S.reviewRow}>
      <View style={S.avatar}><Icon name="receipt-outline"/></View>
      <View style={{flex:1}}><Txt style={S.label}>Review expenses</Txt><Txt style={S.muted}>{review.length} payments without a reason</Txt></View>
      <Icon name="chevron-forward" size={18}/>
    </Pressable>}
    <Card style={{gap:16}}><Heading title="Spending breakdown" sub="Your actual share by category"/>
      {totals.length?totals.map(([name,v],i)=><View key={name} style={{gap:6}}><View style={S.row}><Txt style={{flex:1}}>{name}</Txt><Txt style={S.label}>{money(v)}</Txt></View>
        <View style={S.track}><View style={[S.fill,{width:Math.min(100,mine?100*v/mine:0)+"%",backgroundColor:[C.accent,"#73C8A6","#4A9A83","#68887D"][i%4]}]}/></View></View>)
        :<Txt style={S.muted}>No personal expenses this period.</Txt>}
    </Card>
    <Card style={{padding:0,overflow:"hidden"}}><View style={{padding:16}}><Heading title="Recent activity" action="View all" onPress={()=>{setFilter("All");setSearch("");navigate("Transactions");}}/></View>
      {normalActivity.slice(0,6).map(t=><TxRow key={t.transaction_id} item={t} onPress={openTx}/>)}
      {!normalActivity.length&&<View style={{padding:18}}><Txt style={S.muted}>No visible transactions this month.</Txt></View>}
    </Card>
  </View>;}
  function transactions(){return <FlatList style={[{flex:1},web&&{minHeight:0}]} data={visible} keyExtractor={t=>String(t.transaction_id)}
    contentContainerStyle={S.content} refreshing={busy} onRefresh={refresh}
    ListHeaderComponent={<View style={{gap:13,marginBottom:8}}>
      <Period month={month} setMonth={setMonth} all/>
      <Button title="Add cash transaction" icon="add-circle-outline" onPress={()=>setSheet({kind:"cash"})}/>
      <Field placeholder="Search names, amounts, categories…" value={search} onChangeText={setSearch}/>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{gap:8}}>{["All","Paid","Received","Cash","FamApp","Needs reason"].map(f=><Chip key={f} title={f} selected={f===filter} onPress={()=>setFilter(f)}/>)}</ScrollView>
      <Txt style={S.muted}>{visible.length} transactions</Txt>
    </View>}
    renderItem={({item})=><View style={{backgroundColor:C.card}}><TxRow item={item} onPress={openTx}/></View>}
    ListEmptyComponent={<Empty icon="search-outline" title="No transactions found" body="Try another search or month."/>}/>;}
  function friendsPage(){
    const active=balances.filter(b=>!b.archived),archived=balances.filter(b=>b.archived);
    const archivedNames=new Set(archived.map(b=>b.person));
    const activeMatches=matches.filter(r=>!archivedNames.has(r.person));
    function friendCard(b){
      const settled=b.settled===true||(b.settled===undefined&&Number(b.balance)===0);
      return <Card key={b.person} style={{gap:12}}>
        <View style={{flexDirection:wide?"row":"column",gap:12,alignItems:wide?"center":"stretch"}}>
        <View style={[S.row,{flex:wide?1:undefined,minWidth:0}]}>
          <View style={S.avatar}><Txt style={{fontSize:20,fontWeight:"700",color:C.accent}}>{b.person.slice(0,1).toUpperCase()}</Txt></View>
          <View style={{flex:1,minWidth:0}}><Txt style={S.h3}>{b.person}</Txt><Txt style={S.muted}>Repaid {money(b.repaid)}</Txt>{b.archived&&<Txt style={S.muted}>Removed from active list</Txt>}</View>
          <Txt style={{fontWeight:"700",color:Number(b.balance)>0?C.green:C.muted}}>{money(b.balance)}</Txt>
        </View>
        <View style={[S.row,{flexWrap:"wrap",justifyContent:wide?"flex-end":"space-between"}]}>
          {Number(b.balance)>0&&<Button secondary title="Record repayment" style={{minHeight:42}} onPress={()=>setSheet({kind:"repay",b})}/>}
          <Pressable accessibilityRole="button" accessibilityLabel={"View statement for "+b.person} onPress={()=>setSheet({kind:"friend-statement",b})} style={S.friendAction}><Icon name="list-outline" size={17}/><Txt style={S.link}>Statement</Txt></Pressable>
          {Number(b.repaid)>0&&<Pressable accessibilityRole="button" accessibilityLabel={"Edit repaid amount for "+b.person} onPress={()=>setSheet({kind:"repayment-history",b})} style={({pressed})=>[S.friendAction,pressed&&{opacity:.7}]}>
            <Icon name="cash-outline" size={17}/><Txt style={S.link}>Edit repaid amount</Txt>
          </Pressable>}
          <Pressable accessibilityRole="button" accessibilityLabel={"Edit name of "+b.person} onPress={()=>setSheet({kind:"friend-edit",b})} style={({pressed})=>[S.friendAction,pressed&&{opacity:.7}]}>
            <Icon name="create-outline" size={17}/><Txt style={S.link}>Edit name</Txt>
          </Pressable>
          {b.archived?<Pressable accessibilityRole="button" accessibilityLabel={"Restore "+b.person} onPress={()=>setSheet({kind:"friend-restore",b})} style={({pressed})=>[S.friendAction,pressed&&{opacity:.7}]}>
            <Icon name="arrow-undo-outline" size={17}/><Txt style={S.link}>Restore</Txt>
          </Pressable>:<Pressable accessibilityRole="button" accessibilityLabel={"Delete "+b.person} accessibilityState={{disabled:!settled}} disabled={!settled} onPress={()=>setSheet({kind:"friend-delete",b})} style={({pressed})=>[S.friendAction,{borderColor:"#634039"},!settled&&{opacity:.4},pressed&&{opacity:.7}]}>
            <Icon name="trash-outline" size={17} color={C.red}/><Txt style={{fontSize:14,fontWeight:"700",color:C.red}}>Delete</Txt>
          </Pressable>}
        </View>
        </View>
        {!settled&&!b.archived&&<Txt style={S.muted}>Settle the balance before deleting this friend.</Txt>}
      </Card>;
    }
    return <View style={{gap:15}}>
    <View style={S.hero}><Txt style={S.heroLabel}>Outstanding from friends · All time</Txt><Txt style={S.heroAmount}>{money(owed)}</Txt></View>
    <Heading title="Friend balances" sub="Recorded repayments are reflected here."/>
    {!active.length?<Empty title={archived.length?"No active friends":"No shared expenses yet"} body={archived.length?"You can restore removed friends below.":"Open a paid transaction to split it with friends."}/>:active.map(friendCard)}
    {!!archived.length&&<><Pressable accessibilityRole="button" accessibilityState={{expanded:showArchivedFriends}} onPress={()=>setShowArchivedFriends(old=>!old)} style={[S.row,{justifyContent:"space-between",paddingVertical:9}]}>
      <Txt style={S.link}>{showArchivedFriends?"Hide":"Show"} deleted friends ({archived.length})</Txt><Icon name={showArchivedFriends?"chevron-up":"chevron-down"}/>
    </Pressable>{showArchivedFriends&&archived.map(friendCard)}</>}
    {lastSettlement&&<Button secondary title={"Undo last recorded repayment · "+lastSettlement.person} onPress={()=>setSheet({kind:"undo",b:lastSettlement})}/>}
    <Heading title="Suggested repayments" sub="Review matching incoming payments before updating balances."/>
    {!activeMatches.length?<Empty title="No matches to review" body="Matching credits will appear here automatically."/>:activeMatches.map(r=><Card key={r.transaction_id} style={{gap:9}}>
      <View style={S.row}><View style={{flex:1}}><Txt style={S.h3}>{r.person}</Txt><Txt style={S.muted}>{sourceLabel(r)} · {dateLabel(r.occurred_at)}</Txt></View><Txt style={S.label}>{money(r.amount)}</Txt></View>
      {r.manual?.length?r.manual.map(p=><Button secondary key={p.id} title={"Link existing repayment · "+dateLabel(p.occurred_at)} onPress={()=>setSheet({kind:"match",r,id:p.id})}/>)
      :<Button title="Review match" onPress={()=>setSheet({kind:"match",r,id:null})}/>}
    </Card>)}
  </View>;}
  function budgetsPage(){return <View style={{gap:14}}>
    <Period month={budgetMonth} setMonth={setBudgetMonth}/>
    <Heading title="Monthly limits" sub="Budgets use only your personal expenses."/>
    {budget.map(b=>{const cap=Number(b.budget_limit||0),used=Number(b.spent||0),ratio=cap?used/cap:0;return <Card key={b.category} style={{gap:13}}>
      <View style={S.row}><View style={S.avatar}><Icon name={icons[b.category]||"wallet-outline"}/></View>
        <View style={{flex:1}}><Txt style={S.h3}>{b.category}</Txt><Txt style={S.muted}>{money(used)} spent</Txt></View>
        <Pressable onPress={()=>setSheet({kind:"budget",b})}><Txt style={S.link}>{cap?"Edit":"Set limit"}</Txt></Pressable>
      </View>{cap>0&&<><View style={S.track}><View style={[S.fill,{width:Math.min(100,ratio*100)+"%",backgroundColor:ratio>=1?C.red:ratio>=.8?C.amber:C.green}]}/></View>
        <View style={S.row}><Txt style={{flex:1,color:ratio>=1?C.red:C.muted,fontSize:13}}>{used>cap?money(used-cap)+" over limit":money(cap-used)+" remaining"}</Txt><Txt style={S.muted}>{money(cap)} limit</Txt></View></>}
    </Card>;})}
    {!budget.length&&<Empty icon="wallet-outline" title="Budgets not loaded yet" body="Refresh or choose another month."/>}
  </View>;}
  async function push(enable){
    setBusy(true);setNotice("");try{
      if(!enable){await api("/push-device","DELETE");setNotice("Notifications disabled.");return;}
      if(web||Constants.appOwnership==="expo"||Constants.executionEnvironment==="storeClient")throw Error("Background push notifications need your own Android build and FCM setup.");
      const N=require("expo-notifications");
      await N.setNotificationChannelAsync("expenses",{name:"Expense alerts",importance:N.AndroidImportance.DEFAULT});
      let permission=await N.getPermissionsAsync();if(permission.status!=="granted")permission=await N.requestPermissionsAsync();
      if(permission.status!=="granted")throw Error("Notification permission not granted.");
      const projectId=Constants.easConfig?.projectId||Constants.expoConfig?.extra?.eas?.projectId;if(!projectId)throw Error("Set up your EAS project first.");
      const token=(await N.getExpoPushTokenAsync({projectId})).data;await api("/push-device","PUT",{token});setNotice("Notifications registered.");
    }catch(e){setError(e.message);}finally{setBusy(false);}
  }
  function healthCard(){
    const needsReconnect=healthStatus==="authentication_failed"||healthStatus==="configuration_missing";
    const next=health?.nextExpectedAt?Date.parse(health.nextExpectedAt):NaN;
    const nextLabel=Number.isFinite(next)&&next>Date.now()?syncDate(health.nextExpectedAt):
      Number.isFinite(next)?"Expected "+syncDate(health.nextExpectedAt)+" (awaiting run)":"Awaiting first scheduled run";
    return <Card style={{gap:14}}>
      <Heading title="Gmail sync health" sub="Automatic imports from FamApp"/>
      {!health&&!healthUnavailable?<View style={S.row}><ActivityIndicator color={C.accent}/><Txt style={S.muted}>Checking sync status…</Txt></View>:
        <View style={[S.healthStatus,{borderColor:healthInfo.color}]} accessibilityLiveRegion="polite">
          <Icon name={healthInfo.icon} size={26} color={healthInfo.color}/>
          <View style={{flex:1,gap:3}}><Txt style={[S.h3,{color:healthInfo.color}]}>{healthInfo.title}</Txt>
            <Txt style={S.muted}>{healthInfo.detail}</Txt></View>
        </View>}
      <View style={S.healthRows}>
        <View style={S.healthRow}><Txt style={S.muted}>Last successful import</Txt><Txt style={S.healthValue}>{syncDate(health?.lastSuccessAt)}</Txt></View>
        <View style={S.healthRow}><Txt style={S.muted}>Last attempt</Txt><Txt style={S.healthValue}>{syncDate(health?.lastAttemptAt)}</Txt></View>
        <View style={S.healthRow}><Txt style={S.muted}>Next automatic sync (estimated)</Txt><Txt style={S.healthValue}>{nextLabel}</Txt></View>
        <View style={S.healthRow}><Txt style={S.muted}>Automatic interval</Txt><Txt style={S.healthValue}>{health?.intervalMinutes||15} minutes</Txt></View>
        {health?.lastResult&&<View style={S.healthRow}><Txt style={S.muted}>Last import results</Txt><Txt style={S.healthValue}>{health.lastResult.inserted||0} new · {health.lastResult.emailsChecked||0} checked</Txt></View>}
      </View>
      {health?.scheduleOverdue&&healthStatus!=="overdue"&&<Txt style={{color:C.amber}}>Automatic sync is overdue, even if manual sync is working.</Txt>}
      {health?.alertQueuedAt&&needsReconnect&&<Txt style={S.muted}>An Android alert was queued at {syncDate(health.alertQueuedAt)}.</Txt>}
      <Button title={busy?"Working…":"Sync FamApp emails"} icon="sync-outline" disabled={busy} onPress={sync}/>
      {!needsReconnect&&<Button secondary title={reconnectGuide?"Hide reconnection instructions":"How to reconnect Gmail"} icon={reconnectGuide?"chevron-up":"help-circle-outline"} onPress={()=>setReconnectGuide(v=>!v)}/>}
      {(reconnectGuide||needsReconnect)&&<View style={{gap:8}}>
        <Txt style={S.label}>Reconnect on your Mac</Txt>
        <Txt style={S.muted}>1. Use your Personal mode Google OAuth client to authorize Gmail again.</Txt>
        <Txt style={S.muted}>2. Update the three Google OAuth secrets in the Vercel backend and redeploy.</Txt>
        <Txt style={S.muted}>3. Return here and tap Sync FamApp emails.</Txt>
        <Button secondary title="Open recovery guide" icon="open-outline" onPress={()=>Linking.openURL("https://github.com/bharadwajneelisetty-oss/FamExpenseTracker#gmail-sync-health-and-recovery").catch(()=>setError("Could not open the recovery guide."))}/>
      </View>}
      <Txt style={S.muted}>Android alerts require registered notifications. If the scheduler or database is offline, the app may only show an overdue or unavailable status.</Txt>
    </Card>;
  }
  function settings(){return <View style={{gap:14}}>
    {healthCard()}
    <Card style={{gap:8}}><Heading title="Connection" sub="Your private cloud PostgreSQL-backed API"/><Txt style={S.muted}>App data refreshed: {lastSync.toLocaleTimeString("en-IN")}</Txt></Card>
    <Card style={{gap:12}}><Heading title="Notifications" sub={web?"Manage alerts for your registered Android device.":"Real background alerts need an Android build and FCM credentials."}/>
      {!web&&<Button title="Enable Android notifications" disabled={busy} onPress={()=>push(true)}/>}<Button secondary title="Disable registered notifications" disabled={busy} onPress={()=>push(false)}/></Card>
    <Card style={{gap:12}}><Heading title="Data and organization" sub="Export visible transactions, recover deleted records and automate categories."/>
      <Button secondary title="Export transactions" icon="download-outline" onPress={()=>setSheet({kind:"export",period:month})}/>
      <Button secondary title="Recently deleted" icon="trash-outline" onPress={()=>setSheet({kind:"trash"})}/>
      <Button secondary title="Smart categories" icon="pricetags-outline" onPress={()=>setSheet({kind:"rules"})}/>
      <Txt style={S.muted}>Database backups are managed separately by the encrypted Mac backup task.</Txt>
    </Card>
    <Card style={{gap:12}}><Heading title="Privacy" sub="Keep selected payments out of regular activity."/>
      <Button secondary title="Hidden payments" icon="lock-closed-outline" onPress={()=>setVaultOpen(true)}/></Card>
    <Card style={{gap:12}}><Heading title="Access" sub="Disconnect this device without deleting your data."/><Button title="Disconnect" danger onPress={logout}/></Card>
  </View>;}
  const menu=<View style={[S.nav,wide?S.sidebar:S.bottomNav]}>
    {wide&&<View style={{gap:7,padding:12,marginBottom:23}}><BrandMark/><Txt style={S.h2}>FamExpense</Txt><Txt style={S.muted}>FamApp & cash</Txt></View>}
    {pages.map(([name,icon])=><Pressable key={name} onPress={()=>navigate(name)} accessibilityRole="button" accessibilityState={{selected:page===name}} style={[wide?S.sideItem:S.navItem,page===name&&{backgroundColor:C.accentSoft}]}>
      <Icon name={icon} color={page===name?C.accent:C.muted}/><Txt numberOfLines={1} style={{fontSize:wide?15:11,fontWeight:page===name?"700":"500",color:page===name?C.accent:C.muted}}>{!wide&&name==="Transactions"?"Activity":!wide&&name==="Overview"?"Home":name}</Txt></Pressable>)}
    {wide&&<View style={{flex:1}}/>}
    {wide&&<Txt style={[S.muted,{padding:12}]}>Local workspace</Txt>}
  </View>;
  return <View style={[S.shell,{flexDirection:wide?"row":"column"}]}>{wide&&menu}
    <View style={[{flex:1,minWidth:0,maxWidth:wide?1100:undefined,width:"100%",alignSelf:"center"},web&&{minHeight:0,alignSelf:wide?"stretch":"center"}]}>
      {top}{page!=="Settings"&&syncWarnings.has(healthStatus)&&<Pressable accessibilityRole="button" accessibilityLabel="Gmail sync needs attention. Open Settings." onPress={()=>navigate("Settings")} style={[S.banner,{backgroundColor:C.card,borderWidth:1,borderColor:healthInfo.color}]}>
        <Icon name={healthInfo.icon} color={healthInfo.color}/><Txt style={{color:healthInfo.color,flex:1,fontWeight:"600"}}>{healthInfo.title} · Open Settings</Txt><Icon name="chevron-forward" color={healthInfo.color}/>
      </Pressable>}{error&&<View style={S.banner}><Txt style={S.error}>{error}</Txt><Pressable onPress={()=>setError("")}><Icon name="close" color={C.red}/></Pressable></View>}
      {notice&&<Pressable style={[S.banner,{backgroundColor:C.mint}]} onPress={()=>setNotice("")}><Txt style={{color:C.green,flex:1}}>{notice}</Txt><Icon name="close"/></Pressable>}
      {page==="Transactions"?transactions():<ScrollView style={web?{flex:1,minHeight:0}:undefined} contentContainerStyle={S.content} keyboardShouldPersistTaps="handled">
        {page==="Overview"?overview():page==="Friends"?friendsPage():page==="Budgets"?budgetsPage():settings()}
      </ScrollView>}
    </View>{!wide&&menu}
    {vaultOpen&&<HiddenVault api={api} close={closeVault} changed={(message,id)=>{knownIds.current.add(id);setNotice(message);refresh();}}/>}
    {!!sheet&&<Editor key={sheet.kind+String(sheet.t?.transaction_id||sheet.b?.category||sheet.b?.person||sheet.r?.transaction_id||"")}
      sheet={sheet} setSheet={setSheet} api={api} month={budgetMonth} after={after}/>}
  </View>;
}

function HiddenPinField({label,value,onChangeText,editable=true,legacy=false}) {
  return <Field label={label} placeholder={legacy?"Previous password":"Enter PIN"} value={value}
    onChangeText={v=>onChangeText(legacy?v:v.replace(/[^0-9]/g,"").slice(0,8))}
    secureTextEntry keyboardType={legacy?"default":"number-pad"} autoCapitalize="none" autoCorrect={false}
    autoComplete="off" maxLength={legacy?128:8} editable={editable}/>;
}
function HiddenVault({api,close,changed}){
  const [configured,setConfigured]=useState(null),[pinOnly,setPinOnly]=useState(true),
    [recoveryConfigured,setRecoveryConfigured]=useState(false),[mode,setMode]=useState("unlock"),
    [password,setPassword]=useState(""),[newPin,setNewPin]=useState(""),[confirm,setConfirm]=useState(""),
    [recoveryInput,setRecoveryInput]=useState(""),[recoveryCode,setRecoveryCode]=useState(""),
    [saved,setSaved]=useState(false),[token,setToken]=useState(""),[expiresAt,setExpiresAt]=useState(0),[items,setItems]=useState([]),
    [selected,setSelected]=useState(null),[confirmDelete,setConfirmDelete]=useState(false),[search,setSearch]=useState(""),
    [busy,setBusy]=useState(false),[error,setError]=useState("");
  const lock=useRef(false),alive=useRef(true);
  const [showTrash,setShowTrash]=useState(false);
  const validPin=v=>/^[0-9]{4,8}$/.test(v);
  const currentValid=pinOnly?validPin(password):password.length>0;
  useEffect(()=>{
    alive.current=true;
    api("/hidden/status").then(r=>{if(alive.current){
      setConfigured(r.configured);setPinOnly(r.pinOnly!==false);setRecoveryConfigured(!!r.recoveryConfigured);
    }}).catch(e=>{if(alive.current)setError(e.message);});
    const sub=AppState.addEventListener("change",state=>{if(state!=="active")close();});
    const onVisibility=()=>{if(document.hidden)close();};
    if(web&&typeof document!=="undefined")document.addEventListener("visibilitychange",onVisibility);
    return ()=>{alive.current=false;sub.remove();if(web&&typeof document!=="undefined")document.removeEventListener("visibilitychange",onVisibility);};
  },[api,close]);
  useEffect(()=>{
    if(!expiresAt)return;
    const timer=setTimeout(close,Math.max(0,expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[expiresAt,close]);
  function clearCredentials(){setPassword("");setNewPin("");setConfirm("");setRecoveryInput("");}
  function clearHistory(){setShowTrash(false);setToken("");setExpiresAt(0);setItems([]);setSelected(null);setConfirmDelete(false);setSearch("");}
  function switchMode(next){
    if(lock.current)return;
    clearCredentials();clearHistory();setRecoveryCode("");setSaved(false);setError("");setMode(next);
  }
  function showRecovery(code){
    if(typeof code!=="string"||!code)throw Error("Recovery code was not returned. Reopen Hidden payments and change your PIN to get a new code.");
    clearHistory();setConfigured(true);setPinOnly(true);setRecoveryConfigured(true);
    setRecoveryCode(code);setSaved(false);setMode("savedCode");
  }
  async function submit(){
    if(lock.current||configured===null)return;
    const creating=configured===false;
    const changing=mode==="change",resetting=mode==="reset";
    if(creating||changing||resetting){
      const pin=creating?password:newPin;
      if(!validPin(pin)||pin!==confirm){setError("Enter 4–8 digits and repeat the same PIN.");return;}
    }
    if((changing||(!creating&&!resetting))&&!currentValid){
      setError(pinOnly?"Enter your 4–8 digit PIN.":"Enter your previous password.");return;
    }
    if(resetting&&!/^[a-fA-F0-9]{32}$/.test(recoveryInput.replace(/[\s-]/g,""))){
      setError("Enter your saved recovery code.");return;
    }
    lock.current=true;setBusy(true);setError("");
    try{
      if(creating){
        const r=await api("/hidden/setup","POST",{password});
        if(alive.current)showRecovery(r.recoveryCode);
      }else if(changing||resetting){
        const body=changing?{currentPin:password,newPin}:{recoveryCode:recoveryInput,newPin};
        const r=await api(changing?"/hidden/change":"/hidden/reset","POST",body);
        if(alive.current)showRecovery(r.recoveryCode);
      }else{
        const r=await api("/hidden/unlock","POST",{password});
        const list=await api("/hidden/transactions","GET",undefined,r.token);
        if(!alive.current)return;
        setItems(list.transactions||[]);setToken(r.token);setExpiresAt(r.expiresAt);
      }
    }catch(e){if(alive.current)setError(e.message);}
    finally{lock.current=false;if(alive.current){setBusy(false);clearCredentials();}}
  }
  async function modify(remove){
    if(lock.current||!selected)return;
    lock.current=true;setBusy(true);setError("");
    const id=selected.transaction_id;
    try{
      const path="/transactions/"+encodeURIComponent(id);
      await api(remove?path:path+"/visibility",remove?"DELETE":"PATCH",remove?undefined:{hidden:false},token);
      changed(remove?"Hidden transaction deleted.":"Transaction restored.",id);
      if(!alive.current)return;
      setItems(old=>old.filter(t=>t.transaction_id!==id));setSelected(null);setConfirmDelete(false);
    }catch(e){if(alive.current){if(e.status===401){setToken("");setExpiresAt(0);setItems([]);setSelected(null);setConfirmDelete(false);setSearch("");}setError(e.message);}}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  if(mode==="savedCode"){
    return <Dialog title="Save your recovery code" sub="PIN saved successfully" close={close} busy={false}>
      <View style={{alignItems:"center",gap:9}}><Icon name="key-outline" size={34}/><Txt style={[S.muted,{textAlign:"center"}]}>Save this one-time code somewhere private, away from this app. It is shown only now. You can use it if you forget your PIN.</Txt></View>
      <Card style={{padding:18,gap:8,alignItems:"center"}}><Txt selectable style={{fontSize:19,fontWeight:"700",textAlign:"center",letterSpacing:1}}>{recoveryCode.match(/.{1,4}/g)?.join(" ")||recoveryCode}</Txt><Txt style={S.muted}>Select the code to copy it.</Txt></Card>
      <Pressable accessibilityRole="checkbox" accessibilityState={{checked:saved}} onPress={()=>setSaved(v=>!v)} style={[S.row,{paddingVertical:12,gap:10}]}><Icon name={saved?"checkbox-outline":"square-outline"}/><Txt style={{flex:1}}>I saved my recovery code</Txt></Pressable>
      <Button title="Continue to unlock" disabled={!saved} onPress={()=>switchMode("unlock")} icon="lock-closed-outline"/>
      <Txt style={[S.muted,{fontSize:12}]}>If you lose both the PIN and recovery code, the app cannot recover hidden payments. Changing or resetting the PIN replaces this code.</Txt>
    </Dialog>;
  }
  if(!token){
    const creating=configured===false,changing=mode==="change",resetting=mode==="reset";
    const title=creating?"Create PIN":changing?"Change PIN":resetting?"Forgot PIN?":"Hidden payments";
    return <Dialog title={title} sub={creating?"Choose a private numeric PIN":changing?"Verify your current PIN":resetting?"Reset using your recovery code":"Locked · Private transaction history"} close={close} busy={busy}>
      <View style={{alignItems:"center",gap:9,paddingVertical:6}}>
        <View style={[S.avatar,{width:56,height:56,borderRadius:18}]}><Icon name={resetting?"key-outline":"lock-closed-outline"} size={27}/></View>
        <Txt style={[S.muted,{textAlign:"center"}]}>{creating?"Use any 4–8 digits. No letters, capitals or symbols.":changing?"Enter your current PIN and choose a new one.":resetting?"Enter the one-time recovery code you saved, then choose a new PIN.":"Enter your separate PIN to view hidden payments."}</Txt>
      </View>
      {configured===null?<>{error?<ErrorLine text={error}/>:<ActivityIndicator color={C.accent}/>}</>:<>
        {!resetting&&<HiddenPinField label={creating?"New PIN":pinOnly?(changing?"Current PIN":"PIN"):"Previous password"} legacy={!creating&&!pinOnly} value={password} onChangeText={setPassword} editable={!busy}/>}
        {resetting&&<Field label="Recovery code" value={recoveryInput} onChangeText={setRecoveryInput} placeholder="Saved recovery code" autoCapitalize="characters" autoCorrect={false} autoComplete="off" secureTextEntry maxLength={64} editable={!busy}/>}
        {(changing||resetting)&&<HiddenPinField label="New PIN" value={newPin} onChangeText={setNewPin} editable={!busy}/>}
        {(creating||changing||resetting)&&<HiddenPinField label="Confirm PIN" value={confirm} onChangeText={setConfirm} editable={!busy}/>}
        {resetting&&!recoveryConfigured&&<Txt style={S.error}>No recovery code was set for the previous version. If you remember your old password, use Change PIN to create one.</Txt>}
        <ErrorLine text={error}/>
        <Button title={busy?"Working…":creating?"Create PIN":changing?"Save new PIN":resetting?"Reset PIN":"Unlock"} icon={creating||changing||resetting?"key-outline":"lock-open-outline"}
          disabled={busy||(resetting&&!recoveryConfigured)||((creating||changing||resetting)&&!confirm)||(!resetting&&!password)} onPress={submit}/>
        {!creating&&(changing||resetting?<Button secondary title="Back to unlock" disabled={busy} onPress={()=>switchMode("unlock")}/>:<>
          <View style={{flexDirection:"row",flexWrap:"wrap",gap:10}}>
            <Button secondary style={{flex:1}} title="Change PIN" icon="key-outline" disabled={busy} onPress={()=>switchMode("change")}/>
            <Button secondary style={{flex:1}} title="Forgot PIN?" disabled={busy} onPress={()=>switchMode("reset")}/>
          </View>
          {!pinOnly&&<Txt style={S.muted}>Your old password still works. Use Change PIN to switch to a numeric PIN and create a recovery code.</Txt>}
        </>)}
      </>}
    </Dialog>;
  }
  if(showTrash)return <Dialog title="Hidden recently deleted" sub="PIN-protected recovery" close={close} busy={false}>
    <Button secondary title="Back to hidden payments" onPress={async()=>{setShowTrash(false);try{const r=await api("/hidden/transactions","GET",undefined,token);if(alive.current)setItems(r.transactions||[]);}catch(e){if(alive.current)setError(e.message);}}}/>
    <TrashContent api={api} token={token} hidden changed={changed}/>
  </Dialog>;
  return <Dialog title={selected?"Hidden transaction":"Hidden payments"} sub="Unlocked · locks automatically after 5 minutes" close={close} busy={busy}>
    {selected?<>
      <Button secondary title="Back to hidden payments" icon="chevron-back" disabled={busy} onPress={()=>{setSelected(null);setConfirmDelete(false);setError("");}}/>
      <View style={S.hero}><Txt style={S.heroLabel}>{selected.person||"Transaction"}</Txt><Txt style={S.heroAmount}>{money(selected.amount)}</Txt><Txt style={S.heroLabel}>{sourceLabel(selected)} · {dateLabel(selected.occurred_at)}</Txt></View>
      <Card style={{gap:8}}><Txt style={S.muted}>Reason</Txt><Txt>{selected.reason||"Not added"}</Txt><Txt style={S.muted}>Category</Txt><Txt>{selected.category||"Uncategorized"}</Txt>{selected.type==="DEBIT"&&<Txt style={S.muted}>Personal share: {money(personal(selected))}</Txt>}</Card>
      <Txt style={S.muted}>Unhide this payment before editing its details.</Txt>
      <ErrorLine text={error}/>
      {!confirmDelete?<><Button title={busy?"Restoring…":"Unhide transaction"} icon="eye-outline" disabled={busy} onPress={()=>modify(false)}/><Button danger title="Delete transaction" icon="trash-outline" disabled={busy} onPress={()=>setConfirmDelete(true)}/></>:<>
        <Txt style={S.error}>Move this hidden payment and its unpaid split to the PIN-protected recently deleted list for 30 days? Payments linked to repayments are protected.</Txt>
        <Button danger title={busy?"Deleting…":"Move to recently deleted"} disabled={busy} onPress={()=>modify(true)}/>
        <Button secondary title="Cancel" disabled={busy} onPress={()=>setConfirmDelete(false)}/>
      </>}
    </>:<>
      <Field placeholder="Search hidden payments" value={search} onChangeText={setSearch}/>
      <Txt style={S.muted}>Hidden payments still count toward totals and friend balances.</Txt>
      {items.filter(t=>[t.person,t.reason,t.category,t.amount,sourceLabel(t)].some(v=>String(v??"").toLowerCase().includes(search.trim().toLowerCase()))).map(t=><TxRow key={t.transaction_id} item={t} onPress={setSelected}/>)}
      {!items.length&&<Empty icon="eye-off-outline" title="No hidden payments" body="Hide a payment from its transaction details to find it here."/>}
      <Button secondary title="Hidden recently deleted" icon="trash-outline" disabled={busy} onPress={()=>setShowTrash(true)}/>
      <Button secondary title="Change PIN" icon="key-outline" disabled={busy} onPress={()=>switchMode("change")}/>
      <Button secondary title="Lock hidden payments" icon="lock-closed-outline" onPress={close}/>
    </>}
  </Dialog>;
}

function EntryForm({sheet,api,after,close}){
  const t=sheet.t,creating=sheet.kind==="cash",cash=creating||t?.entry_source==="CASH";
  const locked=!creating&&!!t?.core_locked;
  const initial=istInput(t?.occurred_at||new Date());
  const [type,setType]=useState(t?.type||"DEBIT"),[amount,setAmount]=useState(t?String(t.amount):""),
    [person,setPerson]=useState(t?.person||""),[date,setDate]=useState(initial.date),[time,setTime]=useState(initial.time),
    [category,setCategory]=useState(categories.includes(t?.category)?t.category:""),[reason,setReason]=useState(t?.reason||""),
    [busy,setBusy]=useState(false),[error,setError]=useState("");
  const [id]=useState(cashEntryId);
  const lock=useRef(false);
  const occurredAt=t&&date===initial.date&&time===initial.time?new Date(t.occurred_at).toISOString():fromIst(date,time);
  const valid=validAmount(amount)&&!!person.trim()&&!!occurredAt&&(type==="CREDIT"||!creating||!!category);
  async function save(){
    if(!valid||lock.current)return;
    lock.current=true;setBusy(true);setError("");
    const body={type,amount:amount.trim(),person:person.trim(),occurredAt,
      category:type==="DEBIT"?(category||null):null,reason};
    try{
      const result=creating?await api("/transactions","POST",{...body,id}):
        await api("/transactions/"+encodeURIComponent(t.transaction_id),"PATCH",{...body,version:t.edit_version});
      after(creating?"Cash transaction saved.":"Transaction updated.",result,sheet);
    }catch(e){setError(e.message);}finally{lock.current=false;setBusy(false);}
  }
  return <Dialog title={creating?"Add cash transaction":"Edit transaction"} sub={cash?"Manual cash entry":"FamApp · original import kept"} close={close} busy={busy}>
    {locked&&<Card style={{gap:5}}><Txt style={{color:C.amber,fontWeight:"600"}}>Linked financial record</Txt><Txt style={S.muted}>This transaction has a split or a linked repayment. You can edit its category and notes, but not its amount, name, date or direction.</Txt></Card>}
    {cash&&!locked?<View style={S.chips}>
      <Chip title="Cash expense" selected={type==="DEBIT"} onPress={()=>!busy&&setType("DEBIT")}/>
      <Chip title="Cash received" selected={type==="CREDIT"} onPress={()=>!busy&&setType("CREDIT")}/>
    </View>:<Txt style={S.label}>{type==="DEBIT"?"Expense":"Received"}</Txt>}
    <Field label="Amount (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" maxLength={15} editable={!busy&&!locked} placeholder="0.00"/>
    <Field label={type==="DEBIT"?"Paid to":"Received from"} value={person} onChangeText={setPerson} editable={!busy&&!locked} maxLength={200} placeholder={type==="DEBIT"?"Shop or person":"Person or source"}/>
    <View style={[S.row,{alignItems:"flex-start"}]}>
      <View style={{flex:1}}><Field label="Date (YYYY-MM-DD)" value={date} onChangeText={setDate} editable={!busy&&!locked} maxLength={10} placeholder="YYYY-MM-DD"/></View>
      <View style={{width:110}}><Field label="Time (IST)" value={time} onChangeText={setTime} editable={!busy&&!locked} maxLength={5} placeholder="HH:MM"/></View>
    </View>
    {!occurredAt&&<Txt style={S.muted}>Use a valid past or current date and 24-hour time, in IST.</Txt>}
    {type==="DEBIT"&&<><Txt style={S.label}>Category {creating?"":"(optional)"}</Txt><View style={S.chips}>
      {(!creating?["Uncategorized",...categories]:categories).map(c=><Chip key={c} title={c} selected={c==="Uncategorized"?!category:category===c} onPress={()=>!busy&&setCategory(c==="Uncategorized"?"":c)}/>)}
    </View></>}
    <Field label="Reason / notes (optional)" value={reason} onChangeText={setReason} editable={!busy} maxLength={1000} multiline placeholder="What was this for?"/>
    {creating&&<Txt style={S.muted}>Adds a cash record to your tracker only. No payment is made.</Txt>}
    {!creating&&!cash&&!locked&&<Txt style={S.muted}>Corrections change your tracker totals; the original Gmail payment details are preserved.</Txt>}
    <ErrorLine text={error}/>
    <Button title={busy?"Saving…":creating?"Save cash transaction":"Save changes"} icon="checkmark-outline" disabled={busy||!valid} onPress={save}/>
    <Button secondary title="Cancel" disabled={busy} onPress={close}/>
  </Dialog>;
}

function ExportDialog({api,close,month}){
  const [period,setPeriod]=useState(month||monthOf(new Date())),[busy,setBusy]=useState(false),[error,setError]=useState(""),[done,setDone]=useState("");
  const lock=useRef(false);
  async function download(format){
    if(lock.current)return;lock.current=true;setBusy(true);setError("");setDone("");
    try{
      const r=await api("/exports?month="+encodeURIComponent(period)+"&format="+format);
      if(!/^FamExpense-(all|\d{4}-\d{2})\.(csv|xlsx)$/.test(r.filename)||typeof r.base64!=="string")throw Error("Unexpected export response.");
      if(web){
        const raw=atob(r.base64),bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
        const url=URL.createObjectURL(new Blob([bytes],{type:r.mime}));
        const a=document.createElement("a");a.href=url;a.download=r.filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      }else{
        const FS=require("expo-file-system/legacy"),Sharing=require("expo-sharing");
        if(!await Sharing.isAvailableAsync())throw Error("File sharing is unavailable on this device.");
        const path=FS.cacheDirectory+r.filename;
        await FS.writeAsStringAsync(path,r.base64,{encoding:FS.EncodingType.Base64});
        await Sharing.shareAsync(path,{mimeType:r.mime,dialogTitle:"Save or share transaction export"});
        // Android's receiving app may still be reading. Leave the private cache file
        // for the OS to reclaim instead of deleting prematurely.
      }
      setDone(r.count+" visible transactions exported.");
    }catch(e){setError(e.message);}finally{lock.current=false;setBusy(false);}
  }
  return <Dialog title="Export transactions" sub="Choose a month or all months" close={close} busy={busy}>
    <Period month={period} setMonth={setPeriod} all/>
    <Txt style={S.muted}>Exports include visible cash and FamApp transactions, notes, and personal and shared amounts. Hidden and recently deleted details are excluded. Keep downloaded financial files private.</Txt>
    <ErrorLine text={error}/>{!!done&&<Txt style={S.link}>{done}</Txt>}
    <Button title={busy?"Preparing…":"Download Excel (.xlsx)"} icon="download-outline" disabled={busy} onPress={()=>download("xlsx")}/>
    <Button secondary title="Download CSV" icon="document-text-outline" disabled={busy} onPress={()=>download("csv")}/>
  </Dialog>;
}

function RulesDialog({api,close}){
  const [rows,setRows]=useState([]),[merchant,setMerchant]=useState(""),[category,setCategory]=useState("Food"),[busy,setBusy]=useState(false),[error,setError]=useState(""),[loading,setLoading]=useState(true),[confirm,setConfirm]=useState(null);
  const lock=useRef(false),alive=useRef(true);
  async function load(){setLoading(true);try{const r=await api("/category-rules");if(alive.current){setRows(r.rules||[]);setError("");}}catch(e){if(alive.current)setError(e.message);}finally{if(alive.current)setLoading(false);}}
  useEffect(()=>{alive.current=true;load();return()=>{alive.current=false;};},[api]);
  async function save(remove){
    if(lock.current)return;lock.current=true;setBusy(true);setError("");
    try{await api("/category-rules",remove?"DELETE":"PUT",remove?{merchant:confirm.merchant}:{merchant:merchant.trim(),category});
      if(alive.current){setConfirm(null);setMerchant("");await load();}
    }catch(e){if(alive.current)setError(e.message);}finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  return <Dialog title="Smart categories" sub="Remember categories for future imports" close={close} busy={busy}>
    <Txt style={S.muted}>Rules match the exact FamApp recipient name, ignoring capitalization and extra spaces. Only future expense emails are categorized. Existing transactions and incoming payments are never changed.</Txt>
    <Field label="Recipient / merchant" value={merchant} onChangeText={setMerchant} editable={!busy} maxLength={200} placeholder="e.g. College Canteen"/>
    <View style={S.chips}>{categories.map(c=><Chip key={c} title={c} selected={category===c} onPress={()=>!busy&&setCategory(c)}/>)}</View>
    <Button title="Save category rule" icon="checkmark-outline" disabled={busy||!merchant.trim()} onPress={()=>save(false)}/>
    <ErrorLine text={error}/>
    {loading?<ActivityIndicator color={C.accent}/>:<>{rows.map(r=><Card key={r.merchant_key} style={{gap:9}}>
      <View style={S.row}><View style={{flex:1}}><Txt style={S.h3}>{r.merchant}</Txt><Txt style={S.muted}>{r.category}</Txt></View>
      <Pressable disabled={busy} onPress={()=>{setMerchant(r.merchant);setCategory(r.category);setConfirm(null);}}><Txt style={S.link}>Edit</Txt></Pressable>
      <Pressable disabled={busy} onPress={()=>setConfirm(r)}><Icon name="trash-outline" color={C.red}/></Pressable></View>
      {confirm?.merchant_key===r.merchant_key&&<><Txt>Remove this rule? Existing categories will stay unchanged.</Txt><Button danger title="Remove rule" disabled={busy} onPress={()=>save(true)}/><Button secondary title="Cancel" disabled={busy} onPress={()=>setConfirm(null)}/></>}
    </Card>)}{!rows.length&&<Empty title="No rules yet" body="Add a merchant above to categorize future expenses automatically."/>}</>}
  </Dialog>;
}

function TrashContent({api,token,hidden=false,changed}){
  const [rows,setRows]=useState([]),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(""),[selected,setSelected]=useState(null);
  const alive=useRef(true),lock=useRef(false);
  async function load(){setLoading(true);try{const r=await api("/trash?hidden="+hidden,"GET",undefined,token);if(alive.current){setRows(r.transactions||[]);setError("");}}catch(e){if(alive.current)setError(e.message);}finally{if(alive.current)setLoading(false);}}
  useEffect(()=>{alive.current=true;load();return()=>{alive.current=false;};},[api,token,hidden]);
  async function restore(){
    if(lock.current||!selected)return;lock.current=true;setBusy(true);setError("");
    try{const id=selected.transaction_id;await api("/trash/"+encodeURIComponent(id)+"/restore","POST",{hidden},token);
      if(alive.current){setRows(old=>old.filter(t=>t.transaction_id!==id));setSelected(null);}changed("Transaction recovered.",id);
    }catch(e){if(alive.current)setError(e.message);}finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  return <View style={{gap:12}}>
    <Txt style={S.muted}>Recover deleted transactions and their original unpaid splits within 30 days. Hidden payments stay hidden when recovered. Expired records cannot be recovered here.</Txt>
    <ErrorLine text={error}/>
    {loading?<ActivityIndicator color={C.accent}/>:rows.length?rows.map(t=><Card key={t.transaction_id} style={{gap:9}}>
      <View style={S.row}><View style={{flex:1}}><Txt style={S.h3}>{t.person}</Txt><Txt style={S.muted}>{sourceLabel(t)} · {dateLabel(t.occurred_at)}</Txt></View><Txt style={S.label}>{money(t.amount)}</Txt></View>
      <Txt style={S.muted}>Recover by {syncDate(t.expires_at)}</Txt>
      {selected?.transaction_id===t.transaction_id?<><Txt>Restore this record and recalculate totals? Saved split participant names are restored as they were at deletion.</Txt><Button title={busy?"Recovering…":"Confirm recovery"} disabled={busy} onPress={restore}/><Button secondary title="Cancel" disabled={busy} onPress={()=>setSelected(null)}/></>:<Button secondary title="Recover transaction" icon="arrow-undo-outline" disabled={busy} onPress={()=>setSelected(t)}/>}
    </Card>):<Empty icon="trash-outline" title="No recently deleted transactions" body="Eligible deleted payments appear here for 30 days."/>}
    <Button secondary title="Refresh deleted records" disabled={busy||loading} onPress={load}/>
  </View>;
}
function FriendStatement({api,b,close}){
  const [data,setData]=useState(null),[loading,setLoading]=useState(true),[error,setError]=useState(""),[attempt,setAttempt]=useState(0),[filter,setFilter]=useState("all");
  useEffect(()=>{let alive=true;setLoading(true);setError("");api("/friends/statement?person="+encodeURIComponent(b.person)).then(r=>{if(alive)setData(r);}).catch(e=>{if(alive)setError(e.message);}).finally(()=>{if(alive)setLoading(false);});return()=>{alive=false;};},[api,b.person,attempt]);
  const rows=(data?.items||[]).filter(r=>filter==="all"||r.kind===filter);
  return <Dialog title="Friend statement" sub={b.person+" · All time"} close={close} busy={false}>
    {loading?<ActivityIndicator color={C.accent}/>:error?<><ErrorLine text={error}/><Button secondary title="Retry" onPress={()=>setAttempt(n=>n+1)}/></>:data&&<>
      <Card style={{gap:8}}>{[["Shared expenses",data.owed],["Repaid",data.repaid],["Outstanding",data.balance]].map(([label,v])=><View key={label} style={S.row}><Txt style={{flex:1}}>{label}</Txt><Txt style={S.h3}>{money(v)}</Txt></View>)}</Card>
      <Txt style={S.muted}>Totals include hidden activity; private payment details are not listed here.</Txt>
      <View style={S.chips}>{[["all","All"],["split","Shared expenses"],["repayment","Repayments"]].map(([v,label])=><Chip key={v} title={label} selected={filter===v} onPress={()=>setFilter(v)}/>)}</View>
      {rows.length?rows.map(r=><Card key={r.kind+":"+r.id} style={{gap:5}}><View style={S.row}><View style={{flex:1}}><Txt style={S.h3}>{r.description}</Txt><Txt style={S.muted}>{r.kind==="split"?"Share owed":"Repayment"} · {dateLabel(r.occurred_at)}</Txt></View><Txt style={{color:r.kind==="repayment"?C.green:C.ink,fontWeight:"700"}}>{r.kind==="repayment"?"−":"+"}{money(r.amount)}</Txt></View>{!!r.note&&<Txt style={S.muted}>{r.note}</Txt>}</Card>):<Empty title="No visible records" body="Choose a different filter or check your friend balances."/>}
    </>}
    <Button secondary title="Close" onPress={close}/>
  </Dialog>;
}

function RepaymentHistory({b,api,close,select}){
  const [rows,setRows]=useState([]),[loading,setLoading]=useState(true),[error,setError]=useState(""),[attempt,setAttempt]=useState(0);
  useEffect(()=>{let alive=true;setLoading(true);setError("");
    (async()=>{try{
      const data=await api("/settlements?person="+encodeURIComponent(b.person));
      if(alive)setRows(data.repayments||[]);
    }catch(e){if(alive)setError(e.message);}finally{if(alive)setLoading(false);}})();
    return()=>{alive=false;};
  },[api,b.person,attempt]);
  return <Dialog title="Edit repaid amount" sub={b.person} close={close} busy={false}>
    <Card style={{gap:8}}>
      <View style={S.row}><Txt style={{flex:1}}>Total repaid</Txt><Txt style={S.h3}>{money(b.repaid)}</Txt></View>
      <View style={S.row}><Txt style={{flex:1}}>Outstanding balance</Txt><Txt style={S.label}>{money(b.balance)}</Txt></View>
    </Card>
    <Txt style={S.muted}>Choose the individual repayment to correct. Totals update automatically. Repayments linked to hidden payments are not shown until restored.</Txt>
    {loading?<ActivityIndicator color={C.accent}/>:error?<><ErrorLine text={error}/><Button secondary title="Retry" onPress={()=>setAttempt(v=>v+1)}/></>:
      rows.length?rows.map(r=><Card key={String(r.id)} style={{gap:10}}>
        <View style={S.row}><View style={{flex:1,minWidth:0,gap:3}}>
          <Txt style={S.h3}>{money(r.amount)}</Txt>
          <Txt style={S.muted}>{r.source_transaction_id?sourceLabel(r)+" linked credit":"Manual repayment"} · {dateLabel(r.occurred_at)}</Txt>
          {!!r.note&&<Txt style={S.muted}>{r.note}</Txt>}
        </View><Button secondary title="Edit amount" icon="create-outline" onPress={()=>select(r)}/></View>
      </Card>):<Empty icon="receipt-outline" title="No visible repayments" body="There are no visible repayment records to edit."/>}
    <Button secondary title="Close" onPress={close}/>
  </Dialog>;
}

function Editor({sheet,setSheet,api,month,after}){
  const {kind,t,b,r,id}=sheet;
  const [amount,setAmount]=useState(kind==="repayment-edit"?String(r.amount):b?.budget_limit?String(b.budget_limit):""),[note,setNote]=useState(""),
    [busy,setBusy]=useState(false),[error,setError]=useState("");
  const [details,setDetails]=useState(null),[friends,setFriends]=useState([]),[selected,setSelected]=useState([]),
    [newName,setNewName]=useState(""),[includeMe,setIncludeMe]=useState(true),[method,setMethod]=useState("equal"),
    [values,setValues]=useState({}),[loading,setLoading]=useState(kind==="split");
  const [remove,setRemove]=useState(false),[confirm,setConfirm]=useState(false);
  const [friendName,setFriendName]=useState(b?.person||"");
  const lock=useRef(false);
  const close=()=>setSheet(null);
  async function run(fn,message){if(lock.current)return;lock.current=true;setBusy(true);setError("");try{const result=await fn();after(message,result,sheet);}catch(e){setError(e.message);}finally{lock.current=false;setBusy(false);}}
  useEffect(()=>{if(kind!=="split")return;let alive=true;(async()=>{try{
    const [d,f]=await Promise.all([api("/transactions/"+encodeURIComponent(t.transaction_id)+"/shares"),api("/friends")]);
    if(!alive)return;setDetails(d);setFriends(f.friends||[]);setSelected(d.shares.map(s=>s.person));setIncludeMe(d.includeMe);
    setMethod(d.exists?"amount":"equal");setValues(Object.fromEntries([["me",String(d.yourShare)],...d.shares.map(s=>["friend:"+s.person.toLowerCase(),String(s.owed_amount)])]));
    }catch(e){if(alive)setError(e.message);}finally{if(alive)setLoading(false);}})();return()=>{alive=false;};},[kind,api,t]);
  function toggle(name){setSelected(old=>old.some(n=>n.toLowerCase()===name.toLowerCase())?old.filter(n=>n.toLowerCase()!==name.toLowerCase()):[...old,name]);}
  const participants=[...(includeMe?[{id:"me",name:"My share"}]:[]),...selected.map(name=>({id:"friend:"+name.toLowerCase(),name}))];
  let allocation=[],splitError="";
  if(kind==="split"&&details)try{if(!selected.length)throw Error("Choose at least one friend.");allocation=splitAmounts(Math.round(Number(details.total)*100),participants.length,method,participants.map(p=>values[p.id]??""));}catch(e){splitError=e.message;}
  const path=t?"/transactions/"+encodeURIComponent(t.transaction_id):"";
  if(kind==="export")return <ExportDialog api={api} close={close} month={sheet.period}/>;
  if(kind==="rules")return <RulesDialog api={api} close={close}/>;
  if(kind==="trash")return <Dialog title="Recently deleted" sub="30-day recovery" close={close} busy={false}><TrashContent api={api} changed={(message,id)=>after(message,{restored:id},sheet)}/></Dialog>;
  if(kind==="friend-statement")return <FriendStatement api={api} b={b} close={close}/>;
  if(kind==="cash"||kind==="edit-entry")return <EntryForm sheet={sheet} api={api} after={after} close={close}/>;
  if(kind==="detail")return <Dialog title="Transaction details" sub={dateLabel(t.occurred_at)} close={close} busy={busy}>
    <View style={S.hero}><Txt style={S.heroLabel}>{t.person}</Txt><Txt style={S.heroAmount}>{money(t.amount)}</Txt>{t.type==="DEBIT"&&<Txt style={S.heroLabel}>Personal share: {money(personal(t))}</Txt>}</View>
    <Card style={{gap:8}}>
      <View style={S.row}><Icon name={t.entry_source==="CASH"?"cash-outline":"mail-outline"}/><Txt style={S.label}>{sourceLabel(t)} · {t.type==="DEBIT"?"Expense":"Received"}</Txt></View>
      {t.type==="DEBIT"&&<Txt style={S.muted}>Category: {t.category||"Uncategorized"}</Txt>}
      <Txt style={S.muted}>Reason: {t.reason||"Not recorded"}</Txt>
      {!!t.original_import&&<View style={{gap:4,borderTopWidth:1,borderTopColor:C.line,paddingTop:8}}>
        <Txt style={S.label}>Original FamApp record</Txt>
        <Txt style={S.muted}>{t.original_import.person} · {money(t.original_import.amount)}</Txt>
        <Txt style={S.muted}>{dateLabel(t.original_import.occurred_at)}</Txt>
      </View>}
    </Card>
    <Button title="Edit transaction" icon="create-outline" disabled={busy} onPress={()=>setSheet({kind:"edit-entry",t})}/>
    {t.type==="DEBIT"&&<Button secondary title={Number(t.friends_share)>0?"View or edit split":"Split expense"} icon="people-outline" disabled={busy} onPress={()=>setSheet({kind:"split",t})}/>}
    <View style={{borderTopWidth:1,borderTopColor:C.line,paddingTop:12,gap:10}}>
      <Button secondary title={t.hidden?"Unhide transaction":"Hide transaction"} icon={t.hidden?"eye-outline":"eye-off-outline"} disabled={busy} onPress={()=>setSheet({kind:"visibility",t})}/>
      <Button danger title="Delete transaction" icon="trash-outline" disabled={busy} onPress={()=>setSheet({kind:"delete",t})}/>
    </View>
  </Dialog>;
  if(kind==="visibility")return <Dialog title={t.hidden?"Unhide transaction?":"Hide transaction?"} sub={money(t.amount)+" · "+(t.reason||t.person)} close={close} busy={busy}>
    <Txt>{t.hidden?"This payment will appear in your regular transaction history again.":"This removes the payment from regular activity and review lists. It still counts toward spending, budgets and friend balances. Find it anytime in Settings → Hidden payments."}</Txt>
    <ErrorLine text={error}/>
    <Button title={busy?"Saving…":t.hidden?"Unhide":"Hide transaction"} icon={t.hidden?"eye-outline":"eye-off-outline"} disabled={busy} onPress={()=>run(()=>api(path+"/visibility","PATCH",{hidden:!t.hidden}),t.hidden?"Transaction restored.":"Transaction hidden. Find it in Settings → Hidden payments.")}/>
    <Button secondary title="Cancel" disabled={busy} onPress={()=>setSheet({kind:"detail",t})}/>
  </Dialog>;
  if(kind==="delete")return <Dialog title="Delete transaction?" sub={money(t.amount)+" · "+(t.reason||t.person)} close={close} busy={busy}>
    <Txt>This removes the payment and its unpaid split from your totals. Recover it in Settings → Recently deleted within 30 days. No real payment or Gmail message is changed.</Txt>
    <Txt style={S.error}>After 30 days recovery expires. Hide instead if you want the payment to remain in your financial totals.</Txt>
    <ErrorLine text={error}/>
    <Button danger title={busy?"Deleting…":"Move to recently deleted"} icon="trash-outline" disabled={busy} onPress={()=>run(()=>api(path,"DELETE"),"Transaction moved to Recently deleted.")}/>
    <Button secondary title="Cancel" disabled={busy} onPress={()=>setSheet({kind:"detail",t})}/>
  </Dialog>;
  if(kind==="split")return <Dialog title="Split expense" sub={money(t.amount)+" · "+(t.reason||t.person)} close={close} busy={busy}>
    {loading?<ActivityIndicator color={C.accent}/>:!details?<ErrorLine text={error}/>:<>
      {details.exists&&<Card style={{gap:6}}><Txt style={S.label}>Saved allocation</Txt><Txt>My share: {money(details.yourShare)}</Txt>{details.shares.map(s=><Txt key={s.id}>{s.person}: {money(s.owed_amount)}</Txt>)}</Card>}
      {!details.canEdit?<Txt style={S.error}>A participant has recorded repayments. This split is protected from editing.</Txt>:<>
        <Txt style={S.label}>Who's sharing?</Txt>
        <View style={S.chips}>{[...new Set([...friends,...selected])].map(f=><Chip key={f} title={f} selected={selected.includes(f)} onPress={()=>toggle(f)}/>)}</View>
        <View style={S.row}><View style={{flex:1}}><Field placeholder="Add friend by name" value={newName} onChangeText={setNewName}/></View><Button secondary title="Add" onPress={()=>{const n=newName.trim();if(!n||n.includes(",")||n.length>120){setError("Enter a valid name without commas.");return;}const saved=friends.find(f=>f.toLowerCase()===n.toLowerCase())||n;if(!selected.some(f=>f.toLowerCase()===saved.toLowerCase()))setSelected(old=>[...old,saved]);setNewName("");setError("");}}/></View>
        <View style={S.row}><Txt style={[S.label,{flex:1}]}>Include myself</Txt><Switch value={includeMe} onValueChange={setIncludeMe} trackColor={{true:C.accent}}/></View>
        <View style={S.chips}>{[["equal","Equal"],["amount","Exact amounts"],["percent","Percentages"]].map(([m,label])=><Chip key={m} title={label} selected={m===method} onPress={()=>{if(m!==method){setMethod(m);setValues({});}}}/>)}</View>
        {method!=="equal"&&participants.map(p=><Field key={p.id} label={p.name+(method==="amount"?" (₹)":" (%)")} value={values[p.id]||""} keyboardType="decimal-pad" onChangeText={v=>setValues(old=>({...old,[p.id]:v}))}/>)}
        {splitError?<Txt style={S.muted}>{splitError}</Txt>:<Card style={{backgroundColor:C.accentSoft,gap:8}}>{participants.map((p,i)=><View style={S.row} key={p.id}><Txt style={{flex:1}}>{p.name}</Txt><Txt style={S.label}>{money(allocation[i]/100)}</Txt></View>)}</Card>}
        <ErrorLine text={error}/>
        <Button title={busy?"Saving…":details.exists?"Save changes":"Save split"} disabled={busy||!!splitError} onPress={()=>run(()=>api(path+"/shares","POST",{friends:selected,includeMe,method,allocations:participants.map(p=>values[p.id]??""),edit:details.exists,version:details.version}),"Expense split saved.")}/>
      </>}
    </>}
  </Dialog>;
  if(kind==="repayment-history")return <RepaymentHistory b={b} api={api} close={close} select={r=>setSheet({kind:"repayment-edit",b,r})}/>;
  if(kind==="repayment-edit"){
    const linked=!!r.source_transaction_id;
    const valid=validAmount(amount);
    const max=Math.max(Number(r.amount),Number(r.amount)+Number(b.balance));
    const unchanged=Number(amount)===Number(r.amount);
    const projected=Number(b.balance)+Number(r.amount)-Number(amount);
    return <Dialog title="Edit repayment amount" sub={b.person+" · "+dateLabel(r.occurred_at)} close={close} busy={busy}>
      <Card style={{gap:6}}><Txt style={S.muted}>Original recorded repayment</Txt><Txt style={S.h2}>{money(r.amount)}</Txt><Txt style={S.muted}>{linked?sourceLabel(r)+" linked credit":"Manual repayment"}</Txt></Card>
      <Field label="Corrected amount (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" editable={!busy} maxLength={15}/>
      {valid&&<View style={S.row}><Txt style={{flex:1}}>Estimated new balance</Txt><Txt style={S.label}>{money(projected)}</Txt></View>}
      {valid&&Number(amount)>max&&<Txt style={S.error}>Maximum current correction is {money(max)}. Existing overpayments can only be reduced.</Txt>}
      {linked?<Txt style={S.muted}>Saving also corrects the amount of the linked incoming credit. Original Gmail details are preserved; the real payment does not change.</Txt>:<Txt style={S.muted}>Only this repayment amount and calculated friend balances will change. Other payments, notes and dates stay the same.</Txt>}
      <ErrorLine text={error}/>
      <Button title={busy?"Saving…":"Save corrected amount"} icon="checkmark-outline" disabled={busy||!valid||unchanged||Number(amount)>max}
        onPress={()=>run(()=>api("/settlements/"+encodeURIComponent(r.id),"PATCH",{amount:amount.trim(),expectedAmount:String(r.amount),person:b.person,expectedSource:r.source_transaction_id??null}),"Repayment amount updated.")}/>
      <Button secondary title="Back to repayments" disabled={busy} onPress={()=>setSheet({kind:"repayment-history",b})}/>
    </Dialog>;
  }
  if(kind==="friend-edit")return <Dialog title="Edit friend" sub={b.person} close={close} busy={busy}>
    <Field label="Friend name" value={friendName} onChangeText={setFriendName} maxLength={120} editable={!busy} autoCapitalize="words"/>
    <Txt style={S.muted}>This changes the name in all saved splits and repayments. Amounts and original FamApp transaction details stay the same. Use the sender name on the incoming payment for repayment suggestions.</Txt>
    <ErrorLine text={error}/>
    <Button title={busy?"Saving…":"Save name"} icon="checkmark-outline" disabled={busy||!friendName.trim()||friendName.trim()===b.person||friendName.includes(",")} onPress={()=>run(()=>api("/friends","PATCH",{person:b.person,name:friendName.trim()}),"Friend renamed.")}/>
    <Button secondary title="Cancel" disabled={busy} onPress={close}/>
  </Dialog>;
  if(kind==="friend-delete")return <Dialog title="Delete friend?" sub={b.person+" · Balance "+money(b.balance)} close={close} busy={busy}>
    <Txt>This removes the settled friend from the active list and saved friend suggestions. Their expense splits, repayments, transaction history and totals will not be deleted.</Txt>
    <Txt style={S.muted}>You can restore them from Show deleted friends. They will also reappear if their financial activity changes.</Txt>
    <ErrorLine text={error}/>
    <Button danger title={busy?"Removing…":"Delete friend"} icon="trash-outline" disabled={busy} onPress={()=>run(()=>api("/friends","DELETE",{person:b.person}),"Friend removed. Payment history kept.")}/>
    <Button secondary title="Cancel" disabled={busy} onPress={close}/>
  </Dialog>;
  if(kind==="friend-restore")return <Dialog title="Restore friend?" sub={b.person} close={close} busy={busy}>
    <Txt>This brings the friend back to your active list. No financial records will change.</Txt>
    <ErrorLine text={error}/>
    <Button title={busy?"Restoring…":"Restore friend"} icon="arrow-undo-outline" disabled={busy} onPress={()=>run(()=>api("/friends/restore","POST",{person:b.person}),"Friend restored.")}/>
    <Button secondary title="Cancel" disabled={busy} onPress={close}/>
  </Dialog>;
  if(kind==="repay")return <Dialog title="Record repayment" sub={b.person+" owes "+money(b.balance)} close={close} busy={busy}>
    <Field label="Amount received (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad"/>
    <Field label="Note (optional)" value={note} onChangeText={setNote}/><ErrorLine text={error}/>
    {confirm&&<Txt style={S.muted}>Confirm this is a repayment that has not already been recorded.</Txt>}
    <Button title={busy?"Saving…":confirm?"Confirm repayment":"Review repayment"} disabled={busy||!validAmount(amount)||Number(amount)>Number(b.balance)} onPress={()=>confirm?run(()=>api("/settlements","POST",{person:b.person,amount,note}),"Repayment recorded."):setConfirm(true)}/>
  </Dialog>;
  if(kind==="match")return <Dialog title="Confirm repayment" sub={r.person+" · "+money(r.amount)} close={close} busy={busy}>
    <Txt>{id?"Link this credit to the existing manually recorded repayment. Your friend’s balance will not decrease again.":"Only confirm if this incoming payment was actually a repayment. This will reduce the outstanding balance."}</Txt>
    <Txt style={S.muted}>{dateLabel(r.occurred_at)}</Txt><ErrorLine text={error}/>
    <Button title={busy?"Saving…":id?"Link existing repayment":"Confirm repayment"} disabled={busy} onPress={()=>run(()=>api("/repayment-matches","POST",{transactionId:r.transaction_id,person:r.person,settlementId:id}),"Repayment confirmed.")}/>
  </Dialog>;
  if(kind==="undo")return <Dialog title="Undo recorded repayment?" sub={b.person} close={close} busy={busy}>
    <Txt>This removes the last recorded repayment and restores the outstanding balance.</Txt><ErrorLine text={error}/>
    <Button danger title={busy?"Removing…":"Confirm undo"} disabled={busy} onPress={()=>run(()=>api("/settlements/"+encodeURIComponent(b.id),"DELETE"),"Repayment undone.")}/>
  </Dialog>;
  return <Dialog title={b.category+" budget"} sub={monthName(month)+" · "+money(b.spent)+" spent"} close={close} busy={busy}>
    <Field label="Monthly spending limit (₹)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad"/><ErrorLine text={error}/>
    <Button title={busy?"Saving…":"Save budget"} disabled={busy||!validAmount(amount)} onPress={()=>run(()=>api("/budgets","PUT",{month,category:b.category,budgetLimit:amount}),"Budget saved.")}/>
    {!!b.budget_limit&&<Button secondary title={remove?"Confirm remove limit":"Remove limit"} disabled={busy} onPress={()=>remove?run(()=>api("/budgets?month="+month+"&category="+encodeURIComponent(b.category),"DELETE"),"Budget removed."):setRemove(true)}/>}
  </Dialog>;
}

const S=StyleSheet.create({
  root:{flex:1,backgroundColor:C.bg},
  shell:{flex:1},text:{color:C.ink,fontSize:15,lineHeight:21},muted:{fontSize:13,color:C.muted,lineHeight:18},
  label:{fontWeight:"600",fontSize:14,color:C.ink},h1:{fontSize:29,fontWeight:"800",lineHeight:36,letterSpacing:-.9},h2:{fontSize:20,fontWeight:"700",lineHeight:27,letterSpacing:-.3},
  h3:{fontSize:16,fontWeight:"700",lineHeight:22},link:{color:C.accent,fontWeight:"700",fontSize:14},
  row:{flexDirection:"row",alignItems:"center",gap:10},sectionHead:{flexDirection:"row",alignItems:"center",gap:12},
  card:{backgroundColor:C.card,borderWidth:1,borderColor:C.line,borderRadius:22,padding:18},content:{padding:16,paddingBottom:30,gap:14},
  top:{flexDirection:"row",alignItems:"center",paddingHorizontal:18,paddingTop:17,paddingBottom:8,gap:12},
  button:{minHeight:49,paddingHorizontal:16,paddingVertical:13,borderRadius:24,backgroundColor:C.accent,flexDirection:"row",gap:8,alignItems:"center",justifyContent:"center"},
  secondary:{backgroundColor:C.accentSoft,borderWidth:1,borderColor:"#315D46"},danger:{backgroundColor:C.danger},
  friendAction:{minHeight:44,flexDirection:"row",alignItems:"center",justifyContent:"center",gap:7,paddingHorizontal:14,borderWidth:1,borderColor:C.line,borderRadius:15,backgroundColor:C.bg},
  chip:{borderRadius:20,paddingVertical:8,paddingHorizontal:12,backgroundColor:C.card,borderWidth:1,borderColor:C.line},chipOn:{backgroundColor:C.accent,borderColor:C.accent},
  chips:{flexDirection:"row",flexWrap:"wrap",gap:7},input:{minHeight:48,backgroundColor:C.card,borderColor:C.line,borderWidth:1,borderRadius:17,paddingHorizontal:14,paddingVertical:11,fontSize:15,color:C.ink},
  iconButton:{width:43,height:43,borderRadius:22,backgroundColor:C.card,borderColor:C.line,borderWidth:1,alignItems:"center",justifyContent:"center"},
  avatar:{width:43,height:43,backgroundColor:C.accentSoft,borderRadius:15,alignItems:"center",justifyContent:"center"},
  tx:{minHeight:72,paddingHorizontal:14,paddingVertical:13,borderBottomWidth:1,borderColor:C.line,flexDirection:"row",alignItems:"center",gap:10},
  hero:{backgroundColor:C.dark,borderRadius:25,padding:23,gap:15,borderWidth:1,borderColor:"#28533E",overflow:"hidden"},
  heroGlow:{position:"absolute",right:-80,top:-100,width:230,height:230,borderRadius:115,backgroundColor:"#183D30"},
  heroGlowSmall:{position:"absolute",right:-47,top:-69,width:150,height:150,borderWidth:1,borderColor:"#36795B",borderRadius:75},
  heroIcon:{width:38,height:38,borderRadius:19,alignItems:"center",justifyContent:"center",backgroundColor:"#1B4936"},
  reviewRow:{flexDirection:"row",alignItems:"center",gap:12,borderRadius:19,borderWidth:1,borderColor:"#294D3C",backgroundColor:C.card,padding:14},heroAmount:{color:C.white,fontWeight:"800",fontSize:34,lineHeight:43,letterSpacing:-.9},
  heroLabel:{fontSize:13,color:"#A9CBB9"},heroValue:{fontSize:18,color:C.white,fontWeight:"700"},heroDivider:{height:1,backgroundColor:"#2B503F"},
  track:{height:8,backgroundColor:"#25352F",borderRadius:8,overflow:"hidden"},fill:{height:8,borderRadius:8,backgroundColor:C.accent},
  nav:{backgroundColor:"#111A16",borderColor:C.line,padding:8},sidebar:{width:225,borderRightWidth:1,paddingTop:20,gap:7},
  bottomNav:{flexDirection:"row",borderTopWidth:1,paddingBottom:Platform.OS==="android"?12:8,justifyContent:"space-between",gap:3},
  navItem:{flex:1,minWidth:0,minHeight:58,justifyContent:"center",alignItems:"center",gap:3,borderRadius:18},
  sideItem:{flexDirection:"row",gap:12,minHeight:49,paddingHorizontal:12,alignItems:"center",borderRadius:16},
  brandMark:{width:47,height:47,backgroundColor:C.accent,borderRadius:15,alignItems:"center",justifyContent:"center"},
  loginWrap:{flex:1,justifyContent:"center",alignItems:"center",padding:20},
  overlay:{flex:1,backgroundColor:"rgba(0,0,0,.75)",justifyContent:"center",alignItems:"center",padding:16},
  dialog:{backgroundColor:C.card,borderColor:C.line,borderWidth:1,borderRadius:26,padding:20,width:"100%",maxWidth:540,maxHeight:"91%",gap:16},
  healthStatus:{flexDirection:"row",gap:12,alignItems:"center",borderWidth:1,borderRadius:16,padding:14,backgroundColor:C.bg},
  healthRows:{gap:12},healthRow:{gap:3},healthValue:{fontSize:14,fontWeight:"600",color:C.ink},
  error:{color:C.red,fontSize:13,lineHeight:18,flexShrink:1},banner:{flexDirection:"row",alignItems:"center",gap:10,backgroundColor:"#391F20",marginHorizontal:16,padding:12,borderRadius:12}
});
