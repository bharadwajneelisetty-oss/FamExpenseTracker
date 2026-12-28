"use strict";
const categories=new Set(["Food","Travel","Shopping","Education","Health","Bills","Entertainment","Other"]);
const normalizeMerchant=value=>typeof value==="string"?value.trim().replace(/\s+/g," ").toLowerCase():"";
const validMerchant=value=>typeof value==="string"&&value.trim().length>0&&value.trim().length<=200&&!/[\x00-\x1f\x7f]/.test(value);
const validPeriod=value=>value==="all"||typeof value==="string"&&/^\d{4}-(0[1-9]|1[0-2])$/.test(value)&&+value.slice(0,4)>=1900;
const headers=["Transaction ID","Date (IST)","Type","Source","Recipient / sender","Category","Amount (INR)","Friends' shares (INR)","Personal expense (INR)","Notes"];
function reportRows(rows){
    return rows.map(t=>[
        t.transaction_id,t.date_ist,t.type,t.entry_source==="CASH"?"Cash":"FamApp",
        t.person,t.category||"Uncategorized",Number(t.amount),Number(t.friends_share),
        t.type==="DEBIT"?Number(t.personal_amount):0,t.reason||""
    ]);
}
function csvCell(v){
    if(typeof v==="number")return Number.isFinite(v)?v.toFixed(2):"";
    let s=String(v??"");
    // Quoted CSV cells can still be interpreted as formulas by spreadsheets.
    if(/^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/u.test(s))s="'"+s;
    return '"'+s.replace(/"/g,'""')+'"';
}
function csv(rows){return Buffer.from("\uFEFF"+[headers,...reportRows(rows)].map(r=>r.map(csvCell).join(",")).join("\r\n")+"\r\n","utf8");}
function xml(v){return String(v??"").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function crc32(b){
    let crc=0xffffffff;
    for(const byte of b){crc^=byte;for(let k=0;k<8;k++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
    return (crc^0xffffffff)>>>0;
}
// Small standard ZIP container: OOXML sheet uses explicit text and numeric cells, never formulas.
function zip(files){
    const locals=[],central=[];let offset=0,length=0;
    for(const [name,value] of Object.entries(files)){
        const n=Buffer.from(name),data=Buffer.from(value),crc=crc32(data);
        const h=Buffer.alloc(30),c=Buffer.alloc(46);
        h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt32LE(crc,14);
        h.writeUInt32LE(data.length,18);h.writeUInt32LE(data.length,22);h.writeUInt16LE(n.length,26);
        c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);
        c.writeUInt32LE(crc,16);c.writeUInt32LE(data.length,20);c.writeUInt32LE(data.length,24);
        c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
        locals.push(h,n,data);central.push(c,n);offset+=h.length+n.length+data.length;length+=c.length+n.length;
    }
    const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(Object.keys(files).length,8);
    end.writeUInt16LE(Object.keys(files).length,10);end.writeUInt32LE(length,12);end.writeUInt32LE(offset,16);
    return Buffer.concat([...locals,...central,end]);
}
function xlsx(rows){
    const cells=[headers,...reportRows(rows)].map((r,i)=>'<row r="'+(i+1)+'">'+r.map((v,j)=>{
        const ref=String.fromCharCode(65+j)+(i+1);
        return typeof v==="number"&&Number.isFinite(v)?'<c r="'+ref+'"><v>'+v+'</v></c>':
            '<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>';
    }).join("")+'</row>').join("");
    return zip({
        "[Content_Types].xml":'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        "_rels/.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "xl/workbook.xml":'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Transactions" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        "xl/worksheets/sheet1.xml":'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="24" customWidth="1"/><col min="2" max="2" width="22" customWidth="1"/><col min="3" max="10" width="24" customWidth="1"/></cols><sheetData>'+cells+'</sheetData><autoFilter ref="A1:J'+(rows.length+1)+'"/></worksheet>'
    });
}
function makeReport(rows,format,month){
    if(!validPeriod(month)||!["csv","xlsx"].includes(format))throw Error("Invalid export format or period");
    const bytes=format==="csv"?csv(rows):xlsx(rows);
    return {filename:"FamExpense-"+month+"."+format,mime:format==="csv"?"text/csv":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",base64:bytes.toString("base64"),count:rows.length};
}
module.exports={categories,normalizeMerchant,validMerchant,validPeriod,makeReport,crc32};
