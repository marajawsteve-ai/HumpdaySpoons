import fs from 'node:fs/promises';
import path from 'node:path';
import { venues, getDrinks } from 'wetherspoons-api';

const BATCH_SIZE = 8;
const BATCH_DELAY_MS = 350;

const NON_BEER_REGEX = /\b(wine|gin|vodka|rum|whisky|whiskey|bourbon|scotch|brandy|cognac|tequila|liqueur|spirit|cocktail|spritz|prosecco|champagne|port|sherry|vermouth|aperitif|mixer|soft drink|soda|cola|pepsi|tonic|lemonade|juice|coffee|tea|water|shot|sambuca|jager|baileys|malibu|pimms|aperol|campari|martini|seltzer|alcopop|vk|wkd|smirnoff|gordon|bombay|bacardi|captain morgan|kraken|jack daniel|jameson|disaronno|archers|southern comfort|tia maria|cointreau|kahlua|pina colada|mojito|margarita|espresso martini|woo woo|sex on the beach|blue lagoon|pitcher)\b/i;

const BEER_REGEX = /\b(ale|ipa|lager|beer|stout|porter|bitter|craft|cask|draught|pilsner|cider|cyder|mild|esb|brewdog|guinness|ruddles|doom bar|abbot|stella|madri|corona|peroni|leffe|moretti|carling|coors|fosters|shipyard|camden|beavertown|neck oil|ghost ship|tribute|proper job|jaipur|wainwright|hobgoblin|pedigree|kopparberg|old mout|strongbow|thatchers|stowford|lilleys|bulmers|magners|aspall|inch'?s|san miguel|budweiser|heineken|amstel|kronenbourg|staropramen|beck'?s|desperados)\b/i;

const KNOWN_ABV = [
  [/punk ipa/i, 5.2], [/hazy jane/i, 5.0], [/elvis juice/i, 6.5], [/ruddles best/i, 3.7],
  [/abbot ale/i, 5.0], [/doom bar/i, 4.0], [/guinness/i, 4.2], [/madri/i, 4.6],
  [/stella.*unfiltered/i, 5.0], [/stella/i, 4.6], [/peroni/i, 5.0], [/carlsberg pilsner/i, 3.4],
  [/carling/i, 4.0], [/coors/i, 4.0], [/fosters/i, 3.7], [/san miguel/i, 5.0],
  [/moretti/i, 4.6], [/heineken/i, 5.0], [/budweiser/i, 4.5], [/amstel/i, 4.1],
  [/kronenbourg/i, 5.0], [/staropramen/i, 5.0], [/leffe blonde/i, 6.6], [/newcastle brown/i, 4.7],
  [/stowford press/i, 4.5], [/strongbow dark fruit/i, 4.0], [/strongbow/i, 4.5],
  [/thatchers/i, 4.8], [/inch'?s/i, 4.5], [/kopparberg/i, 4.0], [/old mout/i, 4.0],
  [/neck oil/i, 4.3], [/camden hells/i, 4.6], [/shipyard/i, 4.5], [/ghost ship/i, 4.5],
  [/tribute/i, 4.2], [/proper job/i, 4.5], [/wainwright/i, 4.1], [/hobgoblin/i, 4.5]
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getAbv(name, rawAbv, descriptions) {
  if (rawAbv && !Number.isNaN(parseFloat(rawAbv))) return parseFloat(rawAbv);
  const aiAbv = descriptions[name]?.abv;
  if (aiAbv && !Number.isNaN(parseFloat(aiAbv))) return parseFloat(aiAbv);
  const found = KNOWN_ABV.find(([re]) => re.test(name));
  return found ? found[1] : null;
}

function toPintPrice(drink, abv) {
  let price = drink.price ?? drink.priceValue ?? drink.prices?.[0]?.price ?? null;
  if (price == null || Number.isNaN(Number(price))) return null;
  price = Number(price);
  if (price > 50) price = price / 100;
  if (price <= 0 || price > 15) return null;

  if (abv && drink.units) {
    const ratio = drink.units / (abv * 0.568);
    if (ratio >= 0.44 && ratio <= 0.54) {
      price = price * 2;
    }
  }
  return Math.round(price * 100) / 100;
}

async function fillMissingCoords(pubs) {
  const missingIndices = [];
  for (let i = 0; i < pubs.length; i++) {
    const [, postcode, lat, lng] = pubs[i];
    if ((!lat || !lng) && postcode) missingIndices.push(i);
  }
  if (!missingIndices.length) return;

  console.log(`Looking up coordinates for ${missingIndices.length} pubs via postcodes.io...`);
  let resolved = 0;

  for (let i = 0; i < missingIndices.length; i += 100) {
    const chunk = missingIndices.slice(i, i + 100);
    try {
      const res = await fetch('https://api.postcodes.io/postcodes?filter=postcode,longitude,latitude', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postcodes: chunk.map((idx) => pubs[idx][1]) })
      });
      const json = await res.json();
      if (json.status === 200 && Array.isArray(json.result)) {
        json.result.forEach((item, pos) => {
          if (item?.result?.latitude && item?.result?.longitude) {
            const pubIdx = chunk[pos];
            pubs[pubIdx][2] = Math.round(item.result.latitude * 10000) / 10000;
            pubs[pubIdx][3] = Math.round(item.result.longitude * 10000) / 10000;
            resolved++;
          }
        });
      }
    } catch (err) {
      console.warn(`Postcode batch ${i} failed: ${err.message}`);
    }
    await sleep(150);
  }

  console.log(`Resolved coordinates for ${resolved}/${missingIndices.length} pubs.`);
}

async function run() {
  let descriptions = {};
  try {
    const rawDesc = await fs.readFile(path.join('data', 'descriptions.json'), 'utf8');
    descriptions = JSON.parse(rawDesc);
  } catch {
    // descriptions.json is optional
  }

  console.log('Fetching full UK Wetherspoon venue list...');
  const allVenues = await venues();
  console.log(`Found ${allVenues.length} venues. Scanning menus in batches of ${BATCH_SIZE}...`);

  const pubs = [];
  const drinksMap = new Map();
  let successCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < allVenues.length; i += BATCH_SIZE) {
    const batch = allVenues.slice(i, i + BATCH_SIZE);

    const results = await Promise.allSettled(
      batch.map(async (venue) => {
        const res = await getDrinks(venue);
        return { venue, res };
      })
    );

    for (const item of results) {
      if (item.status !== 'fulfilled') {
        skippedCount++;
        continue;
      }
      const { venue, res } = item.value;
      if (!res || res.status === 'unavailable' || !Array.isArray(res.drinks) || !res.drinks.length) {
        skippedCount++;
        continue;
      }

      const name = venue.name || venue.venueName || 'Wetherspoon Pub';
      const postcode = venue.address?.postcode || venue.postcode || '';
      const lat = Number(
        venue.location?.latitude ?? venue.address?.location?.latitude ?? venue.lat ?? venue.latitude ?? 0
      );
      const lng = Number(
        venue.location?.longitude ?? venue.address?.location?.longitude ?? venue.lng ?? venue.longitude ?? 0
      );

      const pubIdx = pubs.length;
      pubs.push([
        name,
        postcode,
        lat ? Math.round(lat * 10000) / 10000 : null,
        lng ? Math.round(lng * 10000) / 10000 : null
      ]);
      successCount++;

      const perPub = new Map();
      for (const d of res.drinks) {
        const dName = (d.name || d.title || d.displayName || '').trim();
        if (!dName) continue;
        const aiStyle = descriptions[dName]?.style || '';
        const text = `${dName} ${aiStyle}`;
        if (NON_BEER_REGEX.test(text)) continue;
        if (!BEER_REGEX.test(text) && !dName.includes(' - ')) continue;

        const abv = getAbv(dName, d.abv, descriptions);
        const pintPrice = toPintPrice(d, abv);
        if (pintPrice == null) continue;

        const existing = perPub.get(dName);
        if (existing == null || pintPrice < existing) {
          perPub.set(dName, pintPrice);
        }
      }

      for (const [dName, pintPrice] of perPub.entries()) {
        if (!drinksMap.has(dName)) drinksMap.set(dName, []);
        drinksMap.get(dName).push([pubIdx, pintPrice]);
      }
    }

    if ((i / BATCH_SIZE) % 10 === 0) {
      console.log(`Progress: ${Math.min(i + BATCH_SIZE, allVenues.length)}/${allVenues.length} venues (${successCount} ok, ${skippedCount} skipped)`);
    }
    await sleep(BATCH_DELAY_MS);
  }

  // Backfill any missing lat/lng coordinates from pub postcodes
  await fillMissingCoords(pubs);

  const drinks = {};
  const sortedNames = [...drinksMap.keys()].sort((a, b) => a.localeCompare(b));
  for (const name of sortedNames) {
    drinks[name] = drinksMap.get(name).sort((a, b) => a[1] - b[1]);
  }

  await fs.mkdir('data', { recursive: true });
  const payload = {
    last_updated: new Date().toISOString(),
    total_pubs: pubs.length,
    total_drinks: sortedNames.length,
    pubs,
    drinks
  };

  await fs.writeFile(path.join('data', 'national_prices.json'), JSON.stringify(payload));
  console.log(`Saved national index: ${pubs.length} pubs, ${sortedNames.length} unique drinks.`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
