import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseImmovlanDetail, buildPortalDedupe, portalDuplicateReason, distinctAgencyListings } from "./advanced-source-extract.mjs";
import { agencyPriority, matchesImmovlanSearch, propertyStatus, zimmoDetails } from "./listing-discovery.mjs";

const config = JSON.parse(fs.readFileSync(new URL("../config/veille-immo.json", import.meta.url), "utf8"));
const location = config.locations.find(item => item.postalCode === "1070");
const house = "https://www.immovlan.be/fr/detail/maison/a-vendre/1070/anderlecht/test1#property";
const advert = "<footer>Pour tout ce que la vie vous réserve. Sous option</footer>";

test("look at the status on the property, not the site footer or related listings", () => {
  assert.equal(propertyStatus(advert, "Maison", ""), "unknown");
  assert.equal(propertyStatus('<span class="v3-detail-status-badge sold">Vendu</span>', "Maison", ""), "sold");
  assert.equal(propertyStatus('<span class="v3-detail-status-badge">Sous option</span>', "Maison", ""), "option");
  assert.equal(propertyStatus("<zimmo-listing-sticker>Onder optie</zimmo-listing-sticker>", "", ""), "option");
  assert.equal(propertyStatus("", "Maison", "SOUS OPTION - visites suspendues"), "option");
});

test("filter before consuming the town limit, keeping configured postal districts", () => {
  const city = config.locations.find(item => item.postalCode === "1000");
  const other = house.replace("1070", "1020");
  assert.deepEqual([other,house].filter(url=>matchesImmovlanSearch(url,location)).slice(0,1), [house]);
  assert.equal(matchesImmovlanSearch(other,city),true);
  assert.equal(matchesImmovlanSearch(house,city),false);
  for (const [postal,slug] of [["1800","vilvorde"],["1640","rhode-saint-genese"],["2800","malines"]]) {
    assert.equal(config.locations.find(item => item.postalCode === postal).immovlanSlug,slug);
  }
});

function fixture(description, type = "maison", seller = "RealEstateAgent", code = "1070") {
  const entity = {
    "@type": "RealEstateListing", description, datePosted: "2026-12-09T14:03:22",
    offers: {price: 55000, offeredBy: {"@type": seller, name: "Agence Sud"}},
    mainEntity: {
      "@type": type === "terrain" ? "Land" : "House",
      additionalProperty: [{propertyID:"propertySubType",value:type === "terrain" ? "LandForHousing" : "House"}],
      address: {postalCode:code,addressLocality:"Anderlecht"}, geo: {latitude:50.83,longitude:4.29},
      numberOfBedrooms: 3
    }
  };
  const html = "<title>" + type + " Anderlecht</title>" + advert
    + '<script type="application/ld&#x2B;json">' + JSON.stringify({"@graph":[entity]}) + "</script>";
  return parseImmovlanDetail(house.replace("maison",type),location,{propertyType:type,maxPrice:100000},
    async () => html, async id => { assert.equal(id,"TEST1"); return ""; });
}

test("parse nested Immovlan listing, preserving original publication and coordinates", async () => {
  const {listing} = await fixture("A vendre");
  assert.equal(listing.price,55000);
  assert.equal(listing.isUnderOption,false);
  assert.equal(listing.bedrooms,3);
  assert.equal(listing.latitude,50.83);
  assert.equal(listing.agentName,"Agence Sud");
  assert.equal(listing.publicationDate,"2026-12-09T14:03:22");
  assert.match(listing.publicationDateSource,/datePosted/);
  assert.equal((await fixture("A vendre","maison","Notary")).listing,null);
  assert.equal((await fixture("A vendre","maison","RealEstateAgent","9999")).listing,null);
});

test("keep a plot advertised for building, not a garage or non-buildable plot", async () => {
  const plot = description => fixture(description,"terrain");
  assert.equal((await plot("Possibilité de construire une maison 2 étages")).listing.propertyType,"terrain");
  for (const text of ["Non constructible", "Garage", "Terre agricole", "Aucune possibilité de construire une maison", "Maison existante"]) {
    assert.equal((await plot(text)).listing,null,text);
  }
});

test("agency ranking, deduplication against portals, and equal-price distinct houses", () => {
  const rank = path => agencyPriority(path,false,["1070","halle"]);
  assert.ok(rank("huis te koop halle") > rank("huis te koop elders"));
  assert.ok(rank("huis te koop halle") > rank("bouwgrond halle"));
  const example = {price:298000, address:"Rue Sud 19 1070 Anderlecht", postalCode:"1070", locality:"Anderlecht",bedrooms:4,surfaceM2:142};
  for (const source of ["Immoweb","Immovlan","Zimmo"]) {
    const index = buildPortalDedupe({listings:[{...example,source}]});
    const agency = {...example,source:"Agence locale (site direct)",url:"https://example.org/1"};
    assert.match(portalDuplicateReason(agency,index),/adresse/);
    assert.equal(portalDuplicateReason({...agency,address:"Rue Nord 7 1070 Anderlecht",surfaceM2:180},index),"");
  }
});

test("one agency listing for two language versions, preserving adjacent properties", () => {
  const fr = {price:239000,postalCode:"1480",locality:"Tubize",address:"Rue de la Station 73 1480 Saintes",
    url:"https://example.org/fr/908/",surfaceM2:115,bedrooms:4};
  const nl = {...fr,url:"https://example.org/nl/908/"};
  const adjacent = {...fr,address:fr.address.replace("73","75"),url:"https://example.org/fr/910/"};
  const diagnostics = [];
  assert.deepEqual(distinctAgencyListings([fr,nl,adjacent],diagnostics),[fr,adjacent]);
  assert.equal(diagnostics.length,1);
});

test("Zimmo only accepts own public property links in the intended scope", () => {
  const link = "https://www.zimmo.be/fr/anderlecht-1070/a-vendre/maison/LTSHR";
  assert.deepEqual(zimmoDetails([link,link+"/",link+"?a=1",link.replace("1070","1080"),
    link.replace("maison","terrain"),link.replace("www.zimmo.be","example.org")],"1070","maison"),[link]);
});
