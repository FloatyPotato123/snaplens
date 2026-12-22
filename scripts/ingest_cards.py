#!/usr/bin/env python3
"""
Cross-Platform Marvel Snap Card & Logo Template Ingestion Pipeline.

Syncs data/cards_database.json and data/cards_templates.json against live
Untapped.gg + MarvelSnapZone endpoints:
  1. Updates OTA Cost/Power/Name/Description changes on existing cards.
  2. Adds newly released & upcoming collectible cards (with real art/stats).
  3. Extracts clean ZNCC logo templates at exact canonical 1/3 card scale
     using multi-variant consensus minus static card-frame subtraction
     (and Skill-plate subtraction for 0-variant Skill cards).
  4. Uses Pillow + NumPy only (works identically on macOS and Ubuntu CI).
"""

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
from scipy.ndimage import binary_closing, binary_opening, label

REPO_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DB_PATH = os.path.join(REPO_DIR, "data", "cards_database.json")
TPL_PATH = os.path.join(REPO_DIR, "data", "cards_templates.json")
ASSETS_DIR = os.path.join(REPO_DIR, "assets", "official_cards")
CACHE_DIR = os.path.join("/tmp", "snap_ingest_cache")

UNTAPPED_URL = "https://snapjson.untapped.gg/v2/latest/en/cards.json"
MSZ_URL = "https://marvelsnapzone.com/getinfo/?searchtype=cards&searchcardstype=true"

# Exact canonical scale: 1024x1024 render has 720px card frame -> 240px canonical canvas = 1/3
CANONICAL_SCALE = 240.0 / 720.0

os.makedirs(ASSETS_DIR, exist_ok=True)
os.makedirs(CACHE_DIR, exist_ok=True)


def http_get_bytes(url, timeout=15):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (SnapDeckScanner/2.0)"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def fetch_json_cached(url, local_path=None):
    if local_path and os.path.exists(local_path):
        with open(local_path, "r", encoding="utf-8") as f:
            return json.load(f)
    data = http_get_bytes(url, timeout=20)
    if local_path:
        with open(local_path, "wb") as f:
            f.write(data)
    return json.loads(data.decode("utf-8"))


def fetch_rgba(url, cache_name):
    path = os.path.join(CACHE_DIR, cache_name)
    if not os.path.exists(path) or os.path.getsize(path) < 500:
        data = http_get_bytes(url, timeout=15)
        with open(path, "wb") as f:
            f.write(data)
    im = Image.open(path).convert("RGBA")
    if im.size != (1024, 1024):
        im = im.resize((1024, 1024), Image.BICUBIC)
    return np.array(im, dtype=np.int16)


def strip_html(text):
    if not text:
        return ""
    text = re.sub(r"<[^>]+>", "", text)
    return re.sub(r"\s+", " ", text).strip()


def build_static_frame_mask(msz_by_id):
    """Build pixel mask AND median RGB of the static card frame using narrow-logo cards."""
    ref_ids = [
        "Bast", "Thor", "Loki", "Wong", "Odin",
        "Wasp", "Korg", "Blade", "Viper", "Shuri"
    ]
    imgs = []
    for cid in ref_ids:
        m = msz_by_id.get(cid)
        if m and m.get("art"):
            try:
                imgs.append(fetch_rgba(m["art"], f"ref_frame2_{cid}.webp"))
            except Exception:
                pass
    stack = np.stack(imgs, axis=0)
    med = np.median(stack[:, :, :, :3], axis=0)
    abs_dev = np.abs(stack[:, :, :, :3] - med).max(axis=3)
    min_agree = max(3, int(len(imgs) * 0.4))
    frame_mask = ((abs_dev < 42) & (stack[:, :, :, 3] > 50)).sum(axis=0) >= min_agree
    from scipy.ndimage import binary_dilation
    frame_mask = binary_dilation(frame_mask, iterations=5)
    return frame_mask, med


def build_static_skill_plate(msz_by_id):
    """Build median RGB/alpha image of the static Skill card frame & backing plate."""
    ref_ids = ["AdamantiumInfusion", "AstralProjection", "TechnoOrganicVirus", "KnightsVow"]
    imgs = []
    for cid in ref_ids:
        m = msz_by_id.get(cid)
        if m and m.get("art"):
            try:
                imgs.append(fetch_rgba(m["art"], f"ref_skill_{cid}.webp"))
            except Exception:
                pass
    if len(imgs) < 2:
        return None
    stack = np.stack(imgs, axis=0)
    return np.median(stack, axis=0)


def keep_main_logo_components(mask, min_area=180):
    """Filter out tiny stray background specks while keeping all logo letters/punctuation."""
    cleaned = binary_opening(mask, iterations=1)
    labeled, num = label(cleaned)
    if num == 0:
        return cleaned
    counts = np.bincount(labeled.ravel())
    counts[0] = 0

    # Find vertical center of mass of significant components in the lower nameplate region (y >= 720)
    large_ids = np.where(counts >= min_area)[0]
    if len(large_ids) == 0:
        return cleaned

    # Reject stray high specks and thin vertical/horizontal card-frame border rails
    keep = np.zeros(num + 1, dtype=bool)
    for comp_id in large_ids:
        cys, cxs = np.where(labeled == comp_id)
        cy = cys.mean()
        cw = int(cxs.max() - cxs.min() + 1)
        ch = int(cys.max() - cys.min() + 1)
        if cy < 700 and counts[comp_id] < 1800:
            continue
        # Thin vertical card-border rail sliver (e.g. left/right frame bevel)
        if cw <= 24 and ch >= 35 and (cxs.mean() < 260 or cxs.mean() > 764):
            continue
        # Thin horizontal bottom card-border rail sliver
        if ch <= 22 and cw >= 180 and cy > 880:
            continue
        keep[comp_id] = True

    out = keep[labeled]
    ys, xs = np.where(out)
    if len(xs) == 0:
        return cleaned
    y0, y1 = max(0, ys.min() - 10), min(mask.shape[0] - 1, ys.max() + 10)
    x0, x1 = max(0, xs.min() - 10), min(mask.shape[1] - 1, xs.max() + 10)
    # Re-admit smaller letter parts (dots on 'i', apostrophes, hyphens >= 30px) inside the tight logo band
    small_keep = (counts >= 30)
    in_band = np.zeros_like(mask)
    in_band[y0:y1 + 1, x0:x1 + 1] = True
    out = out | (small_keep[labeled] & in_band)
    return out


def pack_template_from_rgba_and_mask(base_rgba, logo_mask, name, cost, power):
    """Downscale extracted 1024x1024 logo + mask by exact canonical 1/3 scale and pack to JSON schema."""
    ys, xs = np.where(logo_mask)
    if len(xs) < 1000:
        return None

    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    raw_w = x1 - x0 + 1
    raw_h = y1 - y0 + 1

    # Exact canonical 1/3 scale, capped at 250px width to match existing wide templates
    scale = CANONICAL_SCALE
    sw = max(24, int(round(raw_w * scale)))
    if sw > 250:
        scale = 250.0 / raw_w
        sw = 250
    sh = max(16, int(round(raw_h * scale)))

    crop_rgb = base_rgba[y0:y1 + 1, x0:x1 + 1, :3].astype(np.uint8)
    crop_mask = (logo_mask[y0:y1 + 1, x0:x1 + 1].astype(np.uint8)) * 255

    # Smooth area/bicubic downscale of both RGB and alpha mask
    rgb_im = Image.fromarray(crop_rgb, mode="RGB").resize((sw, sh), Image.LANCZOS)
    mask_im = Image.fromarray(crop_mask, mode="L").resize((sw, sh), Image.BILINEAR)

    rgb_arr = np.array(rgb_im, dtype=np.float32)
    mask_arr = (np.array(mask_im, dtype=np.uint8) >= 120)

    lum = 0.299 * rgb_arr[:, :, 0] + 0.587 * rgb_arr[:, :, 1] + 0.114 * rgb_arr[:, :, 2]

    pts = lum[mask_arr]
    count = int(pts.size)
    if count < 400:
        return None

    mean = float(pts.mean())
    centered = np.clip(np.round(lum - mean), -128, 127).astype(np.int8)
    centered[~mask_arr] = 0

    active_vals = centered[mask_arr].astype(np.float64)
    std = float(math.sqrt(float(np.sum(active_vals * active_vals))))
    if std < 100.0:
        return None

    # LSB-first bitpacking matching src/logo_matcher.js: (maskBuf[idx >> 3] >> (idx & 7)) & 1
    flat_mask = mask_arr.ravel()
    packed_mask = np.packbits(flat_mask, bitorder="little")

    return {
        "sw": sw,
        "sh": sh,
        "sCount": count,
        "sStd": round(std, 1),
        "mask": base64.b64encode(packed_mask.tobytes()).decode("ascii"),
        "gray": base64.b64encode(centered.ravel().tobytes()).decode("ascii"),
        "name": name,
        "cost": int(cost),
        "power": int(power),
    }


def extract_logo_template(def_id, card_info, msz_entry, frame_mask, frame_med, skill_plate):
    """Extract a clean logo template for a card using the highest-precision available method."""
    base_rgba = None
    for url in [
        (msz_entry or {}).get("art"),
        f"https://static.marvelsnap.pro/cards/{def_id}.webp",
        f"https://snapjson.untapped.gg/art/render/framebreak/common/512/{def_id}.webp",
    ]:
        if not url:
            continue
        try:
            base_rgba = fetch_rgba(url, f"card_{def_id}_base.webp")
            break
        except Exception:
            continue
    if base_rgba is None:
        raise RuntimeError("Could not download base card artwork from any CDN")

    # Save official base card webp to assets/official_cards/
    asset_dest = os.path.join(ASSETS_DIR, f"{def_id}.webp")
    cached_base = os.path.join(CACHE_DIR, f"card_{def_id}_base.webp")
    if not os.path.exists(asset_dest) and os.path.exists(cached_base):
        with open(cached_base, "rb") as src, open(asset_dest, "wb") as dst:
            dst.write(src.read())

    # Detect Skill cards geometrically: no orange Power hexagon in top-right (800, 120)
    is_skill = int(base_rgba[120, 800, 3]) < 30

    # Try variant consensus first (gold standard: pixel-exact logo isolation)
    variant_urls = [v["art"] for v in (msz_entry or {}).get("variants", []) if v.get("art")][:4]
    variant_imgs = []
    for idx, vurl in enumerate(variant_urls):
        try:
            vimg = fetch_rgba(vurl, f"card_{def_id}_v{idx}.webp")
            # Make sure variant is actually different artwork (not identical copy of base)
            mid_diff = np.abs(vimg[250:600, 250:750, :3] - base_rgba[250:600, 250:750, :3]).mean()
            if mid_diff > 18.0:
                variant_imgs.append(vimg)
            if len(variant_imgs) >= 3:
                break
        except Exception:
            continue

    logo_mask = None
    method = "none"

    if len(variant_imgs) >= 1 and not is_skill:
        # Multi-variant consensus!
        imgs = [base_rgba] + variant_imgs
        stack = np.stack(imgs, axis=0)
        rgb_range = (stack[:, :, :, :3].max(axis=0) - stack[:, :, :, :3].min(axis=0)).max(axis=2)
        alpha_min = stack[:, :, :, 3].min(axis=0)
        tol = 16 if len(imgs) == 2 else 22
        # Only strip pixels in frame_mask that actually match the static frame's color (preserves letters crossing the border!)
        diff_from_frame = np.abs(base_rgba[:, :, :3] - frame_med).max(axis=2)
        is_frame_pixel = frame_mask & (diff_from_frame < 65)
        mask = (rgb_range < tol) & (alpha_min > 120) & (~is_frame_pixel)
        mask[:640, :] = False
        mask[:, :80] = False
        mask[:, 944:] = False
        logo_mask = keep_main_logo_components(mask, min_area=220)
        method = f"consensus({len(imgs)} imgs)"

    elif is_skill and skill_plate is not None:
        # Skill card: subtract static Skill backing plate
        diff = np.abs(base_rgba[:, :, :3] - skill_plate[:, :, :3]).max(axis=2)
        mask = (diff > 28) & (base_rgba[:, :, 3] > 120)
        mask[:640, :] = False
        mask[:, :80] = False
        mask[:, 944:] = False
        yy, xx = np.ogrid[:1024, :1024]
        in_art_circle = ((xx - 512) ** 2 + (yy - 375) ** 2) < (340 ** 2)
        mask[in_art_circle & (yy < 650)] = False
        logo_mask = keep_main_logo_components(mask, min_area=150)
        method = "skill-plate-diff"

    else:
        # Fallback for 0-variant non-Skill card: subtract static card frame and isolate bottom nameplate
        r = base_rgba[:, :, 0].astype(np.float32)
        g = base_rgba[:, :, 1].astype(np.float32)
        b = base_rgba[:, :, 2].astype(np.float32)
        a = base_rgba[:, :, 3]
        lum = 0.299 * r + 0.587 * g + 0.114 * b
        sat = np.maximum(np.maximum(r, g), b) - np.minimum(np.minimum(r, g), b)
        mask = (a > 120) & (~frame_mask) & ((lum > 145) | (sat > 55) | (lum < 32))
        mask[:750, :] = False
        mask[:, :140] = False
        mask[:, 884:] = False
        logo_mask = keep_main_logo_components(mask, min_area=180)
        method = "single-card-fallback"

    tpl = pack_template_from_rgba_and_mask(
        base_rgba, logo_mask, card_info["name"], card_info["cost"], card_info["power"]
    )
    return tpl, method, base_rgba, logo_mask


def is_placeholder_template(tpl):
    """Detect Unity pre-release 'CardName_Logo' text placeholders (wide, short, low contrast)."""
    if not tpl:
        return True
    return tpl.get("sw", 0) >= 195 and tpl.get("sh", 999) <= 36 and tpl.get("sStd", 9999) < 2400


def run_ingestion(untapped_local=None, msz_local=None, montage_path=None, force_ids=None):
    force_set = set(force_ids or [])
    print("=" * 80)
    print("🔄 MARVEL SNAP CROSS-PLATFORM CARD & LOGO TEMPLATE INGESTION")
    print("=" * 80)

    untapped = fetch_json_cached(UNTAPPED_URL, untapped_local)
    msz_raw = fetch_json_cached(MSZ_URL, msz_local)
    msz = msz_raw["success"]["cards"] if isinstance(msz_raw, dict) and "success" in msz_raw else msz_raw

    u_by_id = {c["defId"]: c for c in untapped if c.get("defId")}
    m_by_id = {c["carddefid"]: c for c in msz if c.get("carddefid")}

    with open(DB_PATH, "r", encoding="utf-8") as f:
        db = json.load(f)
    with open(TPL_PATH, "r", encoding="utf-8") as f:
        tpls = json.load(f)

    db_by_id = {c["cardDefId"]: c for c in db if c.get("cardDefId")}
    print(f"Loaded DB: {len(db)} cards | Templates: {len(tpls)} templates")

    # 1. Update OTA stats (cost/power/name/description) on existing DB cards & templates
    ota_updates = 0
    for c in db:
        cid = c.get("cardDefId")
        u = u_by_id.get(cid)
        if not u:
            continue
        changed = False
        if u.get("cost") is not None and c.get("cost") != u["cost"]:
            c["cost"] = u["cost"]
            changed = True
        if u.get("power") is not None and c.get("power") != u["power"]:
            c["power"] = u["power"]
            changed = True
        if u.get("name") and c.get("name") != u["name"]:
            c["name"] = u["name"]
            changed = True
        if u.get("description"):
            clean_desc = strip_html(u["description"])
            if clean_desc and c.get("description") != clean_desc:
                c["description"] = clean_desc
        if changed:
            ota_updates += 1

    # Sync cost/power/name on existing templates too
    for cid, t in tpls.items():
        u = u_by_id.get(cid)
        if u:
            if u.get("cost") is not None:
                t["cost"] = u["cost"]
            if u.get("power") is not None:
                t["power"] = u["power"]
            if u.get("name"):
                t["name"] = u["name"]

    print(f"Updated OTA stats on {ota_updates} existing cards.")

    # 2. Identify all collectible + real upcoming Doomsday/Mech cards to ingest
    skip_suffix_re = re.compile(
        r"(Classic|Champion|Avengers|XMen|Thunderbolts|GuardiansOfTheGalaxy|WebSlingers|BrotherhoodOfMutants|CelestialsChosen|Augment)$",
        re.IGNORECASE,
    )

    candidates = []
    for cid, u in u_by_id.items():
        if skip_suffix_re.search(cid):
            continue
        m = m_by_id.get(cid)
        is_collectible = u.get("collectible") is True
        is_season_pass = u.get("isSeasonPass") is True
        if not (is_collectible or is_season_pass):
            continue
        # Skip unreleased 0-variant non-Skill cards (cannot build clean consensus template yet)
        if m and m.get("status") == "unreleased" and len(m.get("variants") or []) == 0 and cid != "IncursionEvent":
            continue

        # Add to DB if missing
        if cid not in db_by_id:
            ts_list = u.get("seriesStartTimestamps") or []
            rel_iso = ""
            if ts_list and ts_list[0] > 0:
                import datetime
                rel_iso = datetime.datetime.fromtimestamp(
                    ts_list[0] / 1000.0, tz=datetime.timezone.utc
                ).strftime("%Y-%m-%dT%H:%M:%SZ")
            new_entry = {
                "power": int(u.get("power", 0)),
                "cost": int(u.get("cost", 0)),
                "name": u.get("name") or (m.get("name") if m else cid),
                "obtainable": True,
                "description": strip_html(u.get("description") or (m.get("ability") if m else "")),
                "releaseDate": rel_iso,
                "cardDefId": cid,
            }
            db.append(new_entry)
            db_by_id[cid] = new_entry
            print(f"  + DB: {cid:32s} | {new_entry['name']} ({new_entry['cost']}/{new_entry['power']})")

        existing_tpl = tpls.get(cid)
        if existing_tpl is None or is_placeholder_template(existing_tpl) or cid in force_set:
            candidates.append((cid, db_by_id[cid], m))

    # Remove known stale placeholder duplicate keys not in DB
    for stale_key in ["MerlinAvalon", "HumanTorchFirstStepsChampions", "KaijuCyclops", "CrimsonBehemoth", "RossRedHulk", "VampiricSpear"]:
        if stale_key in tpls and stale_key not in db_by_id:
            del tpls[stale_key]
            print(f"  - Removed stale placeholder template: {stale_key}")

    print(f"\nExtracting templates for {len(candidates)} missing cards...")
    if candidates:
        frame_mask, frame_med = build_static_frame_mask(m_by_id)
        skill_plate = build_static_skill_plate(m_by_id)

        previews = []
        extracted = 0
        failed = []

        def process_one(item):
            cid, info, m = item
            try:
                tpl, method, base_rgba, mask = extract_logo_template(cid, info, m, frame_mask, frame_med, skill_plate)
                return cid, tpl, method, base_rgba, mask, None
            except Exception as exc:
                return cid, None, "error", None, None, str(exc)

        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(process_one, item) for item in candidates]
            for fut in as_completed(futs):
                cid, tpl, method, base_rgba, mask, err = fut.result()
                if tpl:
                    tpls[cid] = tpl
                    extracted += 1
                    print(f"  ✓ TPL: {cid:32s} | {tpl['sw']:3d}x{tpl['sh']:3d} ({tpl['sCount']:5d} pts) [{method}]")
                    if montage_path and mask is not None:
                        ys, xs = np.where(mask)
                        out = base_rgba.astype(np.uint8).copy()
                        out[~mask, 3] = 0
                        crop = Image.fromarray(out[ys.min():ys.max() + 1, xs.min():xs.max() + 1])
                        previews.append((cid, crop))
                else:
                    failed.append((cid, err or method))
                    print(f"  ✗ TPL: {cid:32s} | FAILED ({err or method})")

        print(f"\nTemplates extracted: {extracted}/{len(candidates)} (failed: {len(failed)})")

        if montage_path and previews:
            previews.sort(key=lambda x: x[0])
            cols = 4
            rows = math.ceil(len(previews) / cols)
            cell_w, cell_h = 300, 140
            sheet = Image.new("RGBA", (cols * cell_w, rows * cell_h), (24, 28, 38, 255))
            for idx, (cid, crop) in enumerate(previews):
                r, c = divmod(idx, cols)
                crop.thumbnail((cell_w - 20, cell_h - 20), Image.LANCZOS)
                ox = c * cell_w + (cell_w - crop.width) // 2
                oy = r * cell_h + (cell_h - crop.height) // 2
                sheet.paste(crop, (ox, oy), crop)
            sheet.save(montage_path)
            print(f"Saved visual montage of {len(previews)} extracted logos to {montage_path}")

    # Save updated JSON files
    db.sort(key=lambda c: c.get("cardDefId", ""))
    with open(DB_PATH, "w", encoding="utf-8") as f:
        json.dump(db, f, indent=2)
    with open(TPL_PATH, "w", encoding="utf-8") as f:
        json.dump(tpls, f)

    print(f"\n✅ Saved {len(db)} cards to {DB_PATH}")
    print(f"✅ Saved {len(tpls)} templates to {TPL_PATH}")


if __name__ == "__main__":
    u_local = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] != "-" else None
    m_local = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] != "-" else None
    montage = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "-" else None
    force = sys.argv[4].split(",") if len(sys.argv) > 4 and sys.argv[4] else []
    run_ingestion(u_local, m_local, montage, force)
