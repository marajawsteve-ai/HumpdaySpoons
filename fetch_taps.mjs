import fs from 'node:fs/promises';
import { venues, getDrinks } from 'wetherspoons-api';

const TARGET_PUBS = [
  'The Prince Arthur',
  'The Tilly Shilling',
  'The Moon on the Square',
  'The Mary Shelley',
  'The Standing Order',
];

const targetSet = new Set(TARGET_PUBS.map((n) => n.toLowerCase()));

async function main() {
  const allVenues = await venues();
  const matched = allVenues.filter((v) => targetSet.has(v.name.toLowerCase()));

  const output = {
    last_updated: new Date().toISOString(),
    pubs: [],
  };

  for (const venue of matched) {
    const result = await getDrinks(venue);
    if (result.status === 'unavailable') {
      console.log(`Skipped ${venue.name}: ${result.reason}`);
      continue;
    }

    output.pubs.push({
      id: venue.id,
      name: venue.name,
      postcode: venue.address?.postcode ?? null,
      lat: venue.location?.lat ?? null,
      lng: venue.location?.lng ?? null,
      taps: result.drinks,
    });
    console.log(`Fetched ${result.drinks.length} drinks for ${venue.name}`);
  }

  await fs.mkdir('data', { recursive: true });
  await fs.writeFile('data/taps.json', JSON.stringify(output, null, 2));
  console.log(`Saved ${output.pubs.length} pubs to data/taps.json`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
