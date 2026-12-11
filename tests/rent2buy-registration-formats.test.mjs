import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { issueApprovedRent2BuyQuote } from "../lib/rent2BuyQuoteIssue.mjs";
import { checkIncomingRent2BuyQuote } from "../api/_rent2buy-quote-verify-handler.mjs";

const valid=["AB23CDE","WGZ8806","A123BCD","ABC123D","A1","1234AB"];
const invalid=["","ABCDEFG","1234567","AB123456","AB12CD34","WGZ88066","ABC123DE"];
test("all four quote registration gates accept modern, NI and legacy UK shapes",()=>{
 for(const path of ["api/rent2buy-quote-preview.js","api/_rent2buy-quote-source.js","api/_rent2buy-quote-verify-handler.mjs","lib/rent2BuyQuoteHandoff.mjs"]){
  const source=fs.readFileSync(new URL("../"+path,import.meta.url),"utf8");
  const pattern=source.match(/\/\^\(\?:\[A-Z\][^\n]+?\$\//)?.[0];
  assert.ok(pattern,path);
  const regex=new RegExp(pattern.slice(1,-1));
  for(const reg of valid) assert.ok(regex.test(reg),path+" "+reg);
  for(const reg of invalid) assert.equal(regex.test(reg),false,path+" "+reg);
 }
});

test("NI and older UK plates can issue and verify signed matrix quotes against exact current source",async()=>{
 const now=Date.now(),secret="test-only-quote-registration-secret-at-least-32-characters";
 for(const registration of valid){
  const source={vehicle:{registration,supplierStockId:"stock-"+registration,title:"Test van",year:new Date().getUTCFullYear()-2,mileage:12000,retailPrice:12000,vatStatus:"plus_vat",status:"available"},sourceRetailPrice:12000,sourceMode:"dealerkit_current_stock"};
  const result=issueApprovedRent2BuyQuote({source,secret,now,selection:{termMonths:48,milesPerMonth:1000,initialExVat:1750}});
  assert.equal(result.ok,true,registration);
  assert.equal(result.quote.monthlyExVat,400);
  const env={RENT2BUY_QUOTE_VERIFIER_ENABLED:"true",RENT2BUY_QUOTE_SIGNING_SECRET:secret};
  const verified=await checkIncomingRent2BuyQuote({token:result.token,registration},{env,now,loadSource:async reg=>{assert.equal(reg,registration);return source}});
  assert.equal(verified.ok,true,registration);
  assert.equal(verified.quote.registration,registration);
  const wrong=await checkIncomingRent2BuyQuote({token:result.token,registration:"ZZ25XYZ"},{env,now,loadSource:async()=>{assert.fail("wrong registration must not load stock")}});
  assert.equal(wrong.ok,false);
 }
});
