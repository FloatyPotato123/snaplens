#!/usr/bin/env python3
"""
Cross-Platform Marvel Snap Card & Native Logo Template Ingestion Pipeline.

Syncs data/cards_database.json and data/cards_templates.json using:
  1. Untapped.gg (snapjson.untapped.gg) for authoritative card metadata (name, cost, power, collectible).
  2. SnapComplete (art.snapcomplete.com/cdn-layer-map.json) for native standalone transparent
     1024x512 Unity game-client logo.webp assets (zero variant-diffing or background art bleed).

Uses Pillow + NumPy only (works identically on macOS and Ubuntu CI).
"""

import argparse
import base64
import json
import math
import os
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
from PIL import Image

REPO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DB_PATH = os.path.join(REPO_DIR, "data", "cards_database.json")
TPL_PATH = os.path.join(REPO_DIR, "data", "cards_templates.json")
CACHE_DIR = os.path.join("/tmp", "sc_logos_cache")

UNTAPPED_URL = "https://snapjson.untapped.gg/v2/latest/en/cards.json"
SNAPCOMPLETE_MAP_URL = "https://art.snapcomplete.com/cdn-layer-map.json"
SNAPCOMPLETE_CDN = "https://art.snapcomplete.com"

# Native 1024x512 Unity logo sprite -> canonical 240x336 card canvas scale
LOGO_SCALE = 0.3055

# Untapped API series enum -> normalized Marvel Snap Series number (0 = Starter/Recruit, 1-5 = Series 1-5)
UNTAPPED_SERIES_MAP = {
    1: 0, 2: 0, 3: 0,  # Starter / Recruit
    4: 1,              # Series 1
    5: 2,              # Series 2
    6: 3,              # Series 3
    7: 4,              # Series 4
    8: 5, 9: 5,        # Series 5 / Season Pass
    10: 4,             # Limited Time Event / Super Premium
}

os.makedirs(CACHE_DIR, exist_ok=True)


def http_get_bytes(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (SnapDeckScanner/3.0)"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def fetch_json(url, cache_path=None):
    if cache_path and os.path.exists(cache_path) and os.path.getsize(cache_path) > 1000:
        with open(cache_path, "r", encoding="utf-8") as f:
            return json.load(f)
    raw = http_get_bytes(url, timeout=30)
    if cache_path:
        with open(cache_path, "wb") as f:
            f.write(raw)
    return json.loads(raw.decode("utf-8"))


def strip_html(text):
    if not text:
        return ""
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", text)).strip()


def is_broken_placeholder(tpl):
    """Detect broken Unity pre-release 'CardName_Logo' text-strip placeholders."""
    if not tpl:
        return True
    return tpl.get("sw", 0) >= 195 and tpl.get("sh", 999) <= 36 and tpl.get("sStd", 9999) < 2400


def resolve_logo_url(def_id, sc_dirs):
    """Resolve native transparent logo.webp URL from SnapComplete's layer map."""
    key = def_id.lower()
    entry = sc_dirs.get(key)
    if not entry and key.startswith("mr"):
        entry = sc_dirs.get("mister" + key[2:])
    if not entry and key.startswith("dr"):
        entry = sc_dirs.get("doctor" + key[2:])
    if not entry:
        return None
    layers = entry.get("layers", {})
    for k, v in layers.items():
        if k.lower().endswith("_logo") or v.endswith("/logo.webp"):
            return f"{SNAPCOMPLETE_CDN}/{v.lstrip('/')}"
    slug = entry.get("slug")
    return f"{SNAPCOMPLETE_CDN}/cards/{slug}/logo.webp" if slug else None


def download_logo(def_id, url):
    dest = os.path.join(CACHE_DIR, f"{def_id}.webp")
    if os.path.exists(dest) and os.path.getsize(dest) > 200:
        return dest
    raw = http_get_bytes(url, timeout=15)
    if len(raw) < 200:
        raise RuntimeError("Empty logo response")
    with open(dest, "wb") as f:
        f.write(raw)
    return dest


def pack_logo_template(webp_path, name, cost, power):
    """Convert native transparent 1024x512 logo.webp into ZNCC bitpacked template."""
    im = Image.open(webp_path).convert("RGBA")
    arr = np.array(im)
    alpha = arr[..., 3]
    ys, xs = np.where(alpha >= 128)
    if len(xs) < 100:
        ys, xs = np.where(alpha > 30)
    if len(xs) < 100:
        return None

    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    bw, bh = x1 - x0 + 1, y1 - y0 + 1

    scale = LOGO_SCALE * (1024.0 / im.width)
    sw = max(16, int(round(bw * scale)))
    sh = max(12, int(round(bh * scale)))

    crop = im.crop((x0, y0, x1 + 1, y1 + 1)).resize((sw, sh), Image.Resampling.LANCZOS)
    carr = np.array(crop, dtype=np.float32)
    mask_arr = carr[..., 3] >= 128
    count = int(mask_arr.sum())
    if sw < 40 or sh < 16 or count < 400:
        return None

    lum = 0.299 * carr[..., 0] + 0.587 * carr[..., 1] + 0.114 * carr[..., 2]
    mean = float(lum[mask_arr].mean())
    centered = np.clip(np.round(lum - mean), -128, 127).astype(np.int8)
    centered[~mask_arr] = 0

    vals = centered[mask_arr].astype(np.float64)
    std = float(math.sqrt(float(np.sum(vals * vals))))
    if std < 400.0:
        return None

    # Reject pre-release placeholder text strips
    if is_broken_placeholder({"sw": sw, "sh": sh, "sStd": std}):
        return None

    packed_mask = np.packbits(mask_arr.ravel(), bitorder="little").tobytes()
    return {
        "sw": sw,
        "sh": sh,
        "sCount": count,
        "sStd": round(std, 1),
        "mask": base64.b64encode(packed_mask).decode("ascii"),
        "gray": base64.b64encode(centered.ravel().tobytes()).decode("ascii"),
        "name": name,
        "cost": int(cost or 0),
        "power": int(power or 0),
    }


def main():
    parser = argparse.ArgumentParser(description="Sync Marvel Snap card DB and SnapComplete native logo templates.")
    parser.add_argument("--untapped-cache", default=None, help="Optional local cache path for untapped cards.json")
    parser.add_argument("--map-cache", default=None, help="Optional local cache path for cdn-layer-map.json")
    parser.add_argument("--refresh-ids", default=None, help="Comma-separated CardDefIds to force-refresh from SnapComplete")
    args = parser.parse_args()

    force_ids = set(x.strip() for x in args.refresh_ids.split(",") if x.strip()) if args.refresh_ids else set()

    print("Fetching Untapped card metadata & SnapComplete layer map...")
    untapped = fetch_json(UNTAPPED_URL, args.untapped_cache)
    sc_map = fetch_json(SNAPCOMPLETE_MAP_URL, args.map_cache)
    sc_dirs = sc_map.get("dirs", {})

    with open(DB_PATH, "r", encoding="utf-8") as f:
        db = json.load(f)
    with open(TPL_PATH, "r", encoding="utf-8") as f:
        tpls = json.load(f)

    db_by_id = {c["cardDefId"]: c for c in db if c.get("cardDefId")}

    stats_updated = 0
    cards_added = 0
    to_fetch = []

    for u in untapped:
        def_id = u.get("defId")
        if not def_id:
            continue
        is_collectible = bool(u.get("collectible")) or bool(u.get("isSeasonPass"))
        if not is_collectible:
            continue

        name = u.get("name") or def_id
        cost = int(u.get("cost") or 0)
        power = int(u.get("power") or 0)
        desc = strip_html(u.get("description") or "")
        series = UNTAPPED_SERIES_MAP.get(u.get("series"))

        # Update or add card in cards_database.json
        existing = db_by_id.get(def_id)
        if existing:
            changed = (
                existing.get("name") != name
                or existing.get("cost") != cost
                or existing.get("power") != power
                or (desc and existing.get("description") != desc)
                or (series is not None and existing.get("series") != series)
            )
            if changed:
                existing["name"] = name
                existing["cost"] = cost
                existing["power"] = power
                if desc:
                    existing["description"] = desc
                if series is not None:
                    existing["series"] = series
                stats_updated += 1
        else:
            # Only add brand-new cards that have a native logo on SnapComplete
            logo_url = resolve_logo_url(def_id, sc_dirs)
            if not logo_url:
                continue
            entry = {
                "cardDefId": def_id,
                "name": name,
                "cost": cost,
                "power": power,
                "description": desc,
                "obtainable": True,
            }
            if series is not None:
                entry["series"] = series
            db.append(entry)
            db_by_id[def_id] = entry
            cards_added += 1

        # Keep template metadata in sync with OTA cost/power/name updates
        cur_tpl = tpls.get(def_id)
        if cur_tpl:
            cur_tpl["name"] = name
            cur_tpl["cost"] = cost
            cur_tpl["power"] = power

        # Queue native logo fetch if missing, broken placeholder, or explicitly requested
        if (def_id not in tpls) or is_broken_placeholder(cur_tpl) or (def_id in force_ids):
            logo_url = resolve_logo_url(def_id, sc_dirs)
            if logo_url:
                to_fetch.append((def_id, logo_url, name, cost, power))

    tpl_updated = 0
    tpl_failed = 0
    if to_fetch:
        print(f"Fetching {len(to_fetch)} native logo.webp assets from art.snapcomplete.com...")
        with ThreadPoolExecutor(max_workers=12) as ex:
            futs = {ex.submit(download_logo, cid, url): (cid, name, cost, power) for cid, url, name, cost, power in to_fetch}
            for fut in as_completed(futs):
                cid, name, cost, power = futs[fut]
                try:
                    webp_path = fut.result()
                    tpl = pack_logo_template(webp_path, name, cost, power)
                    if tpl:
                        tpls[cid] = tpl
                        tpl_updated += 1
                    else:
                        tpl_failed += 1
                except Exception as e:
                    print(f"  [skip] {cid}: {e}")
                    tpl_failed += 1

    # Keep cards_templates.json strictly aligned with collectible cards (including alternate-logo aliases)
    is_valid_tpl = lambda k, v: (k in db_by_id) or (isinstance(v, dict) and v.get("cardDefId") in db_by_id)
    pruned = len([k for k, v in tpls.items() if not is_valid_tpl(k, v)])
    tpls = {k: v for k, v in tpls.items() if is_valid_tpl(k, v)}

    with open(DB_PATH, "w", encoding="utf-8") as f:
        json.dump(db, f, indent=2)
    with open(TPL_PATH, "w", encoding="utf-8") as f:
        json.dump(tpls, f, separators=(",", ":"))

    print(
        f"Sync complete: {len(db)} cards in DB (+{cards_added} new, {stats_updated} OTA updates) | "
        f"{len(tpls)} templates (+{tpl_updated} native SnapComplete logos, {pruned} pruned, {tpl_failed} skipped)"
    )


if __name__ == "__main__":
    main()
