import fs from 'node:fs/promises';
import { venues, getDrinks } from 'wetherspoons-api';

const TARGET_PUBS = [
  'The Prince Arthur',
  'The Tilly Shilling',
  'The Moon on the Square',
  'The Mary Shelley',
  'The Standing Order',
];

const DESC_PATH = 'data/descriptions.json';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const targetSet = new Set(TARGET_PUBS.map((n) => n.toLowerCase()));

async function loadCache() {
  try {
    const raw = await fs.readFile(DESC_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function enrichBatch(drinkNames) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`;
  const prompt = `You are a UK pub & drinks expert. For each drink name below (from a J D Wetherspoon menu), return a JSON object mapping the exact drink name to:
- "style": short style label (e.g. "Hazy IPA", "Dry Apple Cider", "Irish Stout", "Soft Drink", "Gin", "White Wine")
- "abv": typical UK ABV string like "4.5%" (or "" if non-alcoholic/unknown)
- "desc": one concise, appetising tasting description (max 18 words)

Return ONLY valid JSON with no markdown fences. Drinks:
${JSON.stringify(drinkNames)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(text);
}

async function main() {
  const allVenues = await venues();
  const matched = allVenues.filter((v) => targetSet.has(v.name.toLowerCase()));

  const output = {
    last_updated: new Date().toISOString(),
    pubs: [],
  };

  const uniqueNames = new Set();

  for (const venue of matched) {
    const result = await getDrinks(venue);
    if (result.status === 'unavailable') {
      console.log(`Skipped ${venue.name}: ${result.reason}`);
      continue;
    }

    for (const d of result.drinks) {
      const name = d.name || d.title || d.displayName;
      if (name) uniqueNames.add(name.trim());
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

  // Enrich any drinks not yet in data/descriptions.json
  const cache = await loadCache();
  const missing = [...uniqueNames].filter((name) => !cache[name]);

  if (missing.length > 0 && GEMINI_API_KEY) {
    console.log(`Enriching ${missing.length} new drinks with Gemini...`);
    const BATCH_SIZE = 30;
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const batch = missing.slice(i, i + BATCH_SIZE);
      try {
        const enriched = await enrichBatch(batch);
        Object.assign(cache, enriched);
        console.log(`Enriched batch ${i / BATCH_SIZE + 1} (${batch.length} drinks)`);
      } catch (err) {
        console.warn(`Batch failed (will retry next run): ${err.message}`);
      }
      // Small pause between batches to stay well inside free-tier rate limits
      await new Promise((r) => setTimeout(r, 2000));
    }
    await fs.writeFile(DESC_PATH, JSON.stringify(cache, null, 2));
    console.log(`Saved ${Object.keys(cache).length} total descriptions to ${DESC_PATH}`);
  } else if (!GEMINI_API_KEY) {
    console.log('No GEMINI_API_KEY set — skipping auto-descriptions.');
  } else {
    console.log('All drinks already cached in descriptions.json.');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
