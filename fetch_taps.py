import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
import requests

# Wetherspoon Order & Pay backend
BASE_URL = "https://ca.jdw-apps.net/api/v0.1"
OUTPUT_PATH = Path("data/taps.json")

# Store the public client key from the Wetherspoon web app in GitHub Secrets
# (Settings -> Secrets and variables -> Actions -> JDW_API_KEY)
API_KEY = os.environ.get("JDW_API_KEY", "")

# Pubs to track (add or remove names as needed)
TARGET_PUBS = [
    "The Prince Arthur",
    "The Tilly Shilling",
    "The Moon on the Square",
    "The Mary Shelley",
    "The Standing Order",
]

# Menu categories to keep
BEER_KEYWORDS = ("real ale", "cask", "craft", "ipa", "draught", "guest ale")

HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; SpoonsTapBot/1.0)",
    "Accept": "application/json",
    "Authorization": f"Bearer {API_KEY}" if API_KEY else "",
}


def fetch_venues(session: requests.Session) -> list[dict]:
    """Fetch the full venue directory and filter to TARGET_PUBS."""
    resp = session.get(f"{BASE_URL}/venues", headers=HEADERS, timeout=20)
    resp.raise_for_status()
    venues = resp.json().get("data", resp.json())

    matched = []
    target_lower = {name.lower() for name in TARGET_PUBS}
    for v in venues:
        name = v.get("name", "")
        if name.lower() in target_lower:
            matched.append(v)
    return matched


def fetch_venue_taps(session: requests.Session, venue_id: str | int) -> list[dict]:
    """Fetch the drinks menu for a single venue and extract beers/ales/IPAs."""
    resp = session.get(
        f"{BASE_URL}/venues/{venue_id}/menus",
        headers=HEADERS,
        timeout=20,
    )
    resp.raise_for_status()
    payload = resp.json()

    taps = []
    # Traverse menu sections -> categories -> items
    for menu in payload.get("data", []):
        for category in menu.get("categories", []):
            cat_name = category.get("name", "")
            if not any(k in cat_name.lower() for k in BEER_KEYWORDS):
                continue

            for item in category.get("items", []):
                if item.get("outOfStock") or not item.get("available", True):
                    continue

                taps.append({
                    "name": item.get("name", "Unknown Beer"),
                    "category": cat_name,
                    "abv": item.get("abv"),
                    "price": item.get("price"),
                    "description": item.get("description", ""),
                })
    return taps


def main() -> None:
    session = requests.Session()
    venues = fetch_venues(session)

    output = {
        "last_updated": datetime.now(timezone.utc).isoformat(),
        "pubs": [],
    }

    for venue in venues:
        venue_id = venue.get("id") or venue.get("venueId")
        try:
            taps = fetch_venue_taps(session, venue_id)
            output["pubs"].append({
                "id": venue_id,
                "name": venue.get("name"),
                "postcode": venue.get("postcode") or venue.get("address", {}).get("postcode"),
                "lat": venue.get("latitude") or venue.get("location", {}).get("lat"),
                "lng": venue.get("longitude") or venue.get("location", {}).get("lng"),
                "taps": taps,
            })
            print(f"Fetched {len(taps)} beers for {venue.get('name')}")
        except requests.RequestException as exc:
            print(f"Warning: skipped {venue.get('name')} ({exc})")

        # Polite delay between requests
        time.sleep(1.5)

    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT_PATH.write_text(json.dumps(output, indent=2), encoding="utf-8")
    print(f"Saved {len(output['pubs'])} pubs to {OUTPUT_PATH}")


if __name__ == "__main__":
    main()
