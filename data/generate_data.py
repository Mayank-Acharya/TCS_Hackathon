"""
Synthetic data generator for the Retail Smart Stock & Replenishment Advisor.

Produces three CSV files for a single mid-sized Indian supermarket:
    sales.csv      - daily product-level sales (2025-01-01 .. 2026-11-26)
    inventory.csv  - daily product-level stock movements (same period)
    calendar.csv   - day-level calendar incl. future dates (.. 2026-12-31)

Demand is simulated from weekday, seasonal, festival, holiday, promotion,
salary-day, weather and trend effects. Sales = min(demand, stock on hand),
so stock-outs censor sales exactly like real POS data.

Run:  python generate_data.py      (deterministic, seed below)
"""

import math
from collections import deque
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

SEED = 2026
rng = np.random.default_rng(SEED)

HIST_START = date(2025, 1, 1)
HIST_END = date(2026, 11, 26)          # last day of recorded history ("yesterday")
CAL_END = date(2026, 12, 31)           # calendar extends into the forecast horizon
PRICE_HIKE_DATE = date(2026, 4, 1)
OUT_DIR = Path(__file__).parent


def d(s):
    return date.fromisoformat(s)


def daterange(a, b):
    n = (b - a).days + 1
    return [a + timedelta(i) for i in range(n)]


# ---------------------------------------------------------------------------
# Calendar definitions (Indian retail context; festival dates approximate)
# ---------------------------------------------------------------------------
PUBLIC_HOLIDAYS = {
    d("2025-01-01"): "New Year's Day", d("2025-01-26"): "Republic Day",
    d("2025-03-14"): "Holi", d("2025-03-31"): "Eid al-Fitr",
    d("2025-04-18"): "Good Friday", d("2025-08-15"): "Independence Day",
    d("2025-08-27"): "Ganesh Chaturthi", d("2025-10-02"): "Gandhi Jayanti / Dussehra",
    d("2025-10-20"): "Diwali", d("2025-12-25"): "Christmas",
    d("2026-01-01"): "New Year's Day", d("2026-01-26"): "Republic Day",
    d("2026-03-04"): "Holi", d("2026-03-20"): "Eid al-Fitr",
    d("2026-04-03"): "Good Friday", d("2026-08-15"): "Independence Day",
    d("2026-09-14"): "Ganesh Chaturthi", d("2026-10-02"): "Gandhi Jayanti",
    d("2026-10-20"): "Dussehra", d("2026-11-08"): "Diwali",
    d("2026-12-25"): "Christmas",
}

# (key, display name, festival date, build-up window in days, store-wide uplift)
FESTIVALS = [
    ("Sankranti", "Makar Sankranti / Pongal", d("2025-01-14"), 2, 1.03),
    ("Holi", "Holi", d("2025-03-14"), 3, 1.05),
    ("Eid", "Eid al-Fitr", d("2025-03-31"), 3, 1.05),
    ("Raksha", "Raksha Bandhan", d("2025-08-09"), 3, 1.04),
    ("Ganesh", "Ganesh Chaturthi", d("2025-08-27"), 3, 1.05),
    ("Dussehra", "Dussehra", d("2025-10-02"), 4, 1.08),
    ("Diwali", "Diwali", d("2025-10-20"), 10, 1.15),
    ("Christmas", "Christmas", d("2025-12-25"), 6, 1.08),
    ("NYE", "New Year's Eve", d("2025-12-31"), 2, 1.10),
    ("Sankranti", "Makar Sankranti / Pongal", d("2026-01-14"), 2, 1.03),
    ("Holi", "Holi", d("2026-03-04"), 3, 1.05),
    ("Eid", "Eid al-Fitr", d("2026-03-20"), 3, 1.05),
    ("Raksha", "Raksha Bandhan", d("2026-08-28"), 3, 1.04),
    ("Ganesh", "Ganesh Chaturthi", d("2026-09-14"), 3, 1.05),
    ("Dussehra", "Dussehra", d("2026-10-20"), 4, 1.08),
    ("Diwali", "Diwali", d("2026-11-08"), 10, 1.15),
    ("Christmas", "Christmas", d("2026-12-25"), 6, 1.08),
    ("NYE", "New Year's Eve", d("2026-12-31"), 2, 1.10),
]

# Store-wide promotional events: (name, start, end, categories, discount %)
STORE_EVENTS = [
    ("Republic Day Sale", d("2025-01-24"), d("2025-01-26"), ["Staples", "Household", "Personal Care"], 15),
    ("Summer Savings Week", d("2025-05-16"), d("2025-05-22"), ["Beverages", "Frozen"], 20),
    ("Independence Day Sale", d("2025-08-13"), d("2025-08-15"), ["Staples", "Snacks", "Household"], 15),
    ("Festive Mega Sale", d("2025-10-13"), d("2025-10-19"), ["Staples", "Snacks", "Household", "Personal Care"], 10),
    ("Black Friday Weekend", d("2025-11-28"), d("2025-11-30"), ["Snacks", "Beverages", "Personal Care", "Household"], 20),
    ("Year-End Sale", d("2025-12-26"), d("2025-12-31"), ["Snacks", "Beverages", "Frozen"], 15),
    ("Republic Day Sale", d("2026-01-24"), d("2026-01-26"), ["Staples", "Household", "Personal Care"], 15),
    ("Summer Savings Week", d("2026-05-15"), d("2026-05-21"), ["Beverages", "Frozen"], 20),
    ("Independence Day Sale", d("2026-08-13"), d("2026-08-15"), ["Staples", "Snacks", "Household"], 15),
    ("Festive Mega Sale", d("2026-11-01"), d("2026-11-07"), ["Staples", "Snacks", "Household", "Personal Care"], 10),
    ("Black Friday Weekend", d("2026-11-27"), d("2026-11-29"), ["Snacks", "Beverages", "Personal Care", "Household"], 20),
    ("Year-End Sale", d("2026-12-26"), d("2026-12-31"), ["Snacks", "Beverages", "Frozen"], 15),
]

OTHER_EVENTS = {
    d("2025-03-09"): "Cricket Final (Live Telecast)",
    d("2025-07-22"): "Heavy Rainfall Alert", d("2025-07-23"): "Heavy Rainfall Alert",
    d("2025-08-19"): "Heavy Rainfall Alert",
    d("2026-03-08"): "Cricket Final (Live Telecast)",
    d("2026-07-14"): "Heavy Rainfall Alert", d("2026-07-15"): "Heavy Rainfall Alert",
    d("2026-09-02"): "Heavy Rainfall Alert",
}


def season_of(dt):
    m = dt.month
    if m in (12, 1, 2):
        return "Winter"
    if m in (3, 4, 5):
        return "Summer"
    if m in (6, 7, 8, 9):
        return "Monsoon"
    return "Post-Monsoon"


# ---------------------------------------------------------------------------
# Product master
# ---------------------------------------------------------------------------
# Weekly shape (Mon..Sun), normalised to mean 1 below
WEEKLY = {
    "daily":   [0.97, 0.95, 0.96, 0.97, 1.00, 1.08, 1.12],
    "general": [0.90, 0.86, 0.90, 0.94, 1.04, 1.30, 1.36],
    "party":   [0.82, 0.80, 0.84, 0.90, 1.10, 1.45, 1.50],
    "stockup": [0.85, 0.80, 0.85, 0.90, 1.00, 1.35, 1.45],
}
WEEKLY = {k: np.array(v) / np.mean(v) for k, v in WEEKLY.items()}

COLS = ["id", "name", "category", "price", "shelf", "lead", "base", "week",
        "amp", "peak", "growth", "elast", "promos", "cover", "safety", "pack", "k", "fest"]
RAW = [
    # Dairy
    ("P001", "Full Cream Milk 1L", "Dairy", 68, 3, 1, 75, "daily", 0, 1, .04, .8, 0, 2, 1, 12, 20,
     {"Diwali": 1.8, "Holi": 1.5, "Eid": 1.8, "Ganesh": 1.3, "Dussehra": 1.3}),
    ("P002", "Toned Milk 500ml", "Dairy", 28, 3, 1, 110, "daily", 0, 1, .03, .8, 0, 2, 1, 24, 20,
     {"Diwali": 1.5, "Holi": 1.4, "Eid": 1.6}),
    ("P003", "Fresh Curd 400g", "Dairy", 45, 7, 1, 38, "daily", .25, 5, .05, 1.2, 3, 5, 1, 12, 12, {"Holi": 1.3}),
    ("P004", "Paneer 200g", "Dairy", 95, 7, 1, 24, "general", 0, 1, .06, 1.5, 3, 5, 1, 12, 10,
     {"Diwali": 2.2, "Holi": 1.6, "Dussehra": 1.5, "Eid": 1.4}),
    ("P005", "Salted Butter 100g", "Dairy", 58, 90, 2, 14, "general", .10, 12, .03, 1.5, 4, 10, 3, 12, 10,
     {"Christmas": 1.4}),
    ("P006", "Cheese Slices 200g", "Dairy", 145, 120, 3, 8, "general", .10, 12, .08, 1.8, 4, 14, 3, 6, 8,
     {"Christmas": 1.8, "NYE": 1.6}),
    ("P007", "Oat Milk 1L", "Dairy", 199, 120, 3, 6, "general", 0, 1, .00, 1.5, 3, 14, 3, 6, 6, {}),
    # Bakery
    ("P008", "White Bread 400g", "Bakery", 45, 4, 1, 58, "daily", 0, 1, -.03, .8, 0, 3, 1, 10, 18, {}),
    ("P009", "Brown Bread 400g", "Bakery", 55, 4, 1, 22, "daily", 0, 1, .30, 1.0, 2, 2, 1, 10, 12, {}),
    ("P010", "Pav Buns (6 pcs)", "Bakery", 35, 3, 1, 32, "general", 0, 1, .02, .8, 0, 2, 1, 12, 14, {"Ganesh": 1.4}),
    ("P011", "Plum Cake 300g", "Bakery", 180, 30, 5, 2.0, "general", 0, 1, .05, 2.0, 0, 14, 3, 6, 5,
     {"Christmas": 22, "NYE": 4}),
    ("P012", "Milk Rusk 300g", "Bakery", 60, 120, 3, 11, "general", .15, 7, -.18, 1.5, 3, 21, 3, 12, 8, {}),
    # Fresh Produce
    ("P013", "Bananas (1 dozen)", "Fresh Produce", 60, 5, 1, 42, "daily", 0, 1, .03, 1.0, 0, 3, 1, 6, 12,
     {"Ganesh": 2.0, "Dussehra": 1.5, "Diwali": 1.3}),
    ("P014", "Tomatoes 1kg", "Fresh Produce", 40, 7, 1, 58, "general", 0, 1, .02, 0, 0, 5, 1, 10, 14, {}),
    ("P015", "Onions 1kg", "Fresh Produce", 45, 30, 2, 66, "general", 0, 1, .02, 0, 0, 5, 2, 10, 15, {}),
    ("P016", "Potatoes 1kg", "Fresh Produce", 35, 30, 2, 62, "general", 0, 1, .02, 0, 0, 5, 2, 10, 15, {}),
    ("P017", "Apples 1kg", "Fresh Produce", 180, 21, 2, 18, "general", .25, 10, .03, 1.2, 2, 5, 2, 6, 10,
     {"Dussehra": 1.4, "Diwali": 1.5}),
    ("P018", "Lemons 250g", "Fresh Produce", 30, 10, 1, 22, "general", .55, 4, .03, 0, 0, 3, 1, 10, 10, {}),
    # Beverages
    ("P019", "Cola 2L", "Beverages", 95, 180, 3, 28, "party", .35, 5, -.05, 2.2, 6, 7, 3, 6, 10,
     {"Holi": 2.0, "Diwali": 1.6, "Christmas": 1.5, "NYE": 2.6}),
    ("P020", "Mango Drink 1.2L", "Beverages", 75, 180, 3, 14, "party", .60, 5, .04, 2.0, 5, 7, 3, 12, 8, {}),
    ("P021", "Packaged Water 1L", "Beverages", 20, 365, 2, 48, "general", .50, 5, .05, 1.0, 2, 7, 3, 12, 12, {}),
    ("P022", "Premium Tea 500g", "Beverages", 280, 365, 3, 11, "stockup", .18, 1, .03, 1.8, 5, 14, 3, 6, 8, {}),
    ("P023", "Instant Coffee 100g", "Beverages", 320, 365, 3, 6, "stockup", .18, 1, .07, 1.8, 4, 14, 3, 6, 6, {}),
    # Snacks
    ("P024", "Potato Chips 52g", "Snacks", 20, 120, 3, 68, "party", .10, 5, .04, 2.0, 6, 7, 3, 24, 12,
     {"Holi": 1.8, "Diwali": 1.6, "NYE": 2.5, "Christmas": 1.4}),
    ("P025", "Namkeen Mix 400g", "Snacks", 110, 120, 3, 16, "party", 0, 1, .04, 1.8, 5, 7, 3, 12, 8,
     {"Diwali": 5.0, "Holi": 2.2, "Dussehra": 1.6, "Raksha": 1.6, "NYE": 1.8}),
    ("P026", "Cream Biscuits 120g", "Snacks", 30, 180, 3, 52, "general", 0, 1, .03, 1.8, 6, 7, 3, 24, 12, {}),
    ("P027", "Dark Chocolate 100g", "Snacks", 150, 270, 4, 9, "party", .10, 12, .15, 2.0, 4, 10, 3, 12, 7,
     {"Diwali": 3.5, "Raksha": 2.8, "Christmas": 2.5}),
    ("P028", "Dry Fruits Gift Box 500g", "Snacks", 650, 180, 5, 1.2, "general", 0, 1, .05, 1.5, 1, 30, 4, 6, 4,
     {"Diwali": 28, "Eid": 5, "Raksha": 4, "Dussehra": 3}),
    # Staples
    ("P029", "Basmati Rice 5kg", "Staples", 520, 365, 3, 10, "stockup", 0, 1, .04, 2.0, 5, 10, 3, 4, 8,
     {"Eid": 1.6, "Diwali": 1.4, "Sankranti": 1.4}),
    ("P030", "Whole Wheat Atta 5kg", "Staples", 265, 120, 3, 21, "stockup", 0, 1, .03, 1.6, 5, 10, 3, 4, 10,
     {"Diwali": 1.5}),
    ("P031", "Toor Dal 1kg", "Staples", 165, 270, 3, 17, "stockup", 0, 1, .03, 1.5, 4, 10, 3, 10, 10, {}),
    ("P032", "Sugar 1kg", "Staples", 48, 365, 3, 28, "stockup", 0, 1, .02, 1.2, 3, 10, 3, 10, 12,
     {"Diwali": 2.2, "Holi": 1.4, "Eid": 1.7, "Ganesh": 1.6, "Sankranti": 1.5, "Raksha": 1.3}),
    ("P033", "Sunflower Oil 1L", "Staples", 155, 270, 3, 23, "stockup", 0, 1, .03, 1.6, 5, 10, 3, 12, 10,
     {"Diwali": 2.0, "Holi": 1.3, "Eid": 1.4}),
    ("P034", "Pure Ghee 1L", "Staples", 620, 270, 4, 5, "stockup", .10, 11, .05, 1.5, 3, 14, 4, 6, 6,
     {"Diwali": 4.0, "Eid": 1.8, "Ganesh": 2.0, "Dussehra": 1.6, "Sankranti": 1.6, "Holi": 1.3}),
    # Frozen
    ("P035", "Vanilla Ice Cream 1L", "Frozen", 220, 180, 3, 11, "party", .65, 5, .05, 2.0, 5, 10, 3, 6, 7,
     {"Christmas": 1.3, "NYE": 1.6}),
    ("P036", "Frozen Green Peas 500g", "Frozen", 110, 365, 3, 7, "general", .20, 6, .03, 1.5, 3, 30, 3, 12, 7, {}),
    # Personal Care
    ("P037", "Bath Soap (4 x 100g)", "Personal Care", 180, 730, 4, 13, "stockup", .10, 5, .03, 1.8, 6, 14, 3, 6, 8, {}),
    ("P038", "Anti-Dandruff Shampoo 340ml", "Personal Care", 320, 730, 4, 6, "stockup", 0, 1, .05, 1.8, 5, 35, 3, 6, 6, {}),
    ("P039", "Toothpaste 150g", "Personal Care", 110, 730, 4, 14, "stockup", 0, 1, .03, 1.5, 5, 14, 3, 12, 9, {}),
    # Household
    ("P040", "Dishwash Liquid 500ml", "Household", 105, 730, 4, 11, "stockup", 0, 1, .04, 1.6, 5, 14, 3, 12, 8,
     {"Diwali": 1.8}),
    ("P041", "Detergent Powder 1kg", "Household", 130, 730, 4, 15, "stockup", .12, 8, .03, 1.6, 5, 28, 3, 12, 9,
     {"Diwali": 1.6}),
    ("P042", "Floor Cleaner 1L", "Household", 199, 730, 4, 6, "stockup", 0, 1, .04, 1.5, 4, 14, 3, 6, 6,
     {"Diwali": 3.0}),
    ("P043", "Incense Sticks (Agarbatti)", "Household", 60, 730, 4, 9, "general", 0, 1, .02, 1.2, 2, 14, 3, 12, 7,
     {"Diwali": 4.5, "Ganesh": 3.0, "Dussehra": 2.4, "Sankranti": 1.5}),
    ("P044", "Mosquito Repellent Refill", "Household", 85, 730, 4, 5, "general", .75, 8, .03, 1.5, 3, 14, 3, 12, 6, {}),
]
# Prototype subset: 20 products that cover every demand pattern above
KEEP = {"P001", "P003", "P004", "P007", "P008", "P011", "P013", "P014", "P019", "P020",
        "P021", "P024", "P025", "P027", "P028", "P032", "P034", "P035", "P041", "P044"}
PRODUCTS = [dict(zip(COLS, r)) for r in RAW if r[0] in KEEP]

LAUNCH = {"P007": d("2026-06-15")}                       # new product, short history
PRICE_HIKE = {"P001": 70, "P002": 29, "P029": 545, "P030": 280, "P031": 175,
              "P032": 50, "P033": 165, "P034": 650, "P022": 295, "P004": 99}
COST_RATIO = {"Dairy": .82, "Bakery": .75, "Fresh Produce": .70, "Beverages": .72, "Snacks": .70,
              "Staples": .85, "Frozen": .72, "Personal Care": .68, "Household": .70}

# Volatile produce prices (monthly), demand responds inversely
PRODUCE_PRICE = {
    "P014": [30, 28, 25, 28, 35, 50, 70, 60, 45, 50, 40, 32],
    "P015": [40, 38, 35, 32, 30, 32, 38, 42, 48, 58, 60, 48],
}
PRODUCE_ELAST = 0.6

# The store's current policy under-buffers: safety stock is a fraction of the
# planned safety days (staff rely on gut feel, no demand forecast).
SAFETY_SCALE = 0.25

# Unexplained demand spikes (bulk purchases) - not in calendar on purpose
ANOMALIES = {("P021", d("2026-05-23")): 350, ("P029", d("2025-12-13")): 40,
             ("P019", d("2026-08-30")): 90, ("P013", d("2025-09-20")): 120}

# Supplier disruptions: deliveries due in the window are delayed to the day after
DISRUPTIONS = {"P004": (d("2026-07-08"), d("2026-07-17")),
               "P033": (d("2025-10-10"), d("2025-10-16"))}

# One-off manual festive pre-orders by the store manager: (product, order date, qty)
FESTIVE_PREORDERS = [
    ("P028", d("2025-10-08"), 90), ("P025", d("2025-10-09"), 120), ("P034", d("2025-10-09"), 40),
    ("P043", d("2025-10-08"), 60), ("P027", d("2025-10-09"), 50), ("P042", d("2025-10-08"), 30),
    ("P011", d("2025-12-12"), 70),
    # 2026: manager over-corrects after last year's stock-outs on gift boxes & ghee
    ("P028", d("2026-10-24"), 320), ("P025", d("2026-10-27"), 150), ("P034", d("2026-10-27"), 110),
    ("P043", d("2026-10-26"), 80), ("P027", d("2026-10-27"), 60), ("P042", d("2026-10-26"), 30),
]


# ---------------------------------------------------------------------------
# Calendar
# ---------------------------------------------------------------------------
def build_calendar():
    rows = []
    for dt in daterange(HIST_START, CAL_END):
        fest_name, fest_phase = "", ""
        for key, name, fdate, win, _ in FESTIVALS:
            delta = (fdate - dt).days
            if delta == 0:
                fest_name, fest_phase = name, "Festival Day"
            elif 1 <= delta <= win and not fest_name:
                fest_name, fest_phase = name, "Build-up"
        ev = next((e for e in STORE_EVENTS if e[1] <= dt <= e[2]), None)
        rows.append({
            "date": dt.isoformat(),
            "day_of_week": dt.strftime("%A"),
            "is_weekend": int(dt.weekday() >= 5),
            "week_of_year": dt.isocalendar()[1],
            "month": dt.month,
            "season": season_of(dt),
            "is_holiday": int(dt in PUBLIC_HOLIDAYS),
            "holiday_name": PUBLIC_HOLIDAYS.get(dt, ""),
            "festival_name": fest_name,
            "festival_phase": fest_phase,
            "promo_event": ev[0] if ev else "",
            "promo_categories": ";".join(ev[3]) if ev else "",
            "promo_discount_pct": ev[4] if ev else 0,
            "is_salary_days": int(dt.day <= 5),
            "other_event": OTHER_EVENTS.get(dt, ""),
        })
    return pd.DataFrame(rows)


# ---------------------------------------------------------------------------
# Demand + promotions
# ---------------------------------------------------------------------------
def festival_multiplier(p, dt):
    mult = 1.0
    for key, _, fdate, win, store_uplift in FESTIVALS:
        delta = (fdate - dt).days
        if delta < -1 or delta > win:
            continue
        peak = p["fest"].get(key, store_uplift)
        if delta == -1:                          # day after: festive items dip
            mult *= 0.8 if key in p["fest"] else 1.0
            continue
        w = 0.6 if delta == 0 else ((win + 1 - delta) / win) ** 1.5
        mult *= 1 + (peak - 1) * w
    return mult


def store_event_on(p, dt):
    for name, a, b, cats, disc in STORE_EVENTS:
        if a <= dt <= b and p["category"] in cats:
            return disc
    return None


def generate_promos(p, dates):
    """Random vendor promotions per product: date -> (type, discount%)."""
    promos = {}
    if p["promos"] == 0:
        return promos
    n_days = len(dates)
    n = rng.poisson(p["promos"] * n_days / 365)
    bogo_ok = p["category"] in ("Snacks", "Personal Care", "Beverages")
    for _ in range(n):
        start = int(rng.integers(0, n_days - 7))
        dur = int(rng.integers(3, 8))
        span = dates[start:start + dur]
        if any(x in promos or store_event_on(p, x) for x in span):
            continue
        if bogo_ok and rng.random() < 0.15:
            ptype, disc = "Buy 1 Get 1", 50
        else:
            ptype, disc = "Price Discount", int(rng.choice([10, 15, 20, 25], p=[.35, .3, .2, .15]))
        for x in span:
            promos[x] = (ptype, disc)
    return promos


def regular_price(p, dt):
    if p["id"] in PRODUCE_PRICE:
        base = PRODUCE_PRICE[p["id"]][dt.month - 1]
        return round(base * (1.05 if dt.year == 2026 else 1.0))
    if dt >= PRICE_HIKE_DATE and p["id"] in PRICE_HIKE:
        return PRICE_HIKE[p["id"]]
    return p["price"]


def simulate_demand(p, dates):
    promos = generate_promos(p, dates)
    week = WEEKLY[p["week"]]
    peak_doy = (p["peak"] - 1) * 30.4 + 15
    out = []
    post_promo_left = 0
    for i, dt in enumerate(dates):
        yrs = (dt - HIST_START).days / 365.25
        lam = p["base"] * (1.05 ** yrs) * ((1 + p["growth"]) ** yrs)
        lam *= week[dt.weekday()]
        lam *= 1 + p["amp"] * math.cos(2 * math.pi * (dt.timetuple().tm_yday - peak_doy) / 365.25)
        lam *= festival_multiplier(p, dt)

        if dt in PUBLIC_HOLIDAYS:
            lam *= 1.08
        if dt.day <= 5:
            lam *= 1.12 if p["week"] == "stockup" else 1.04
        elif dt.day >= 26 and p["week"] == "stockup":
            lam *= 0.94

        ev = OTHER_EVENTS.get(dt, "")
        if ev == "Heavy Rainfall Alert":
            lam *= 0.9 if p["id"] in ("P022", "P023", "P044") else 0.55
        elif ev.startswith("Cricket") and p["category"] in ("Snacks", "Beverages"):
            lam *= 1.8

        reg = regular_price(p, dt)
        if p["id"] in PRODUCE_PRICE:
            ref = np.mean(PRODUCE_PRICE[p["id"]])
            lam *= (ref / reg) ** PRODUCE_ELAST

        ptype, disc = "", 0
        ev_disc = store_event_on(p, dt)
        if ev_disc is not None:
            ptype, disc = "Store Event", ev_disc
            lam *= 1.05                                   # extra footfall during sale
        elif dt in promos:
            ptype, disc = promos[dt]
        if disc:
            eff = disc / 100 * (0.8 if ptype == "Buy 1 Get 1" else 1.0)
            lam *= 1 + p["elast"] * eff
            post_promo_left = 3 if p["shelf"] >= 60 else 0
        elif post_promo_left > 0:                         # pantry-loading dip
            lam *= 0.85
            post_promo_left -= 1

        if p["id"] in LAUNCH:
            age = (dt - LAUNCH[p["id"]]).days
            lam *= 1 / (1 + math.exp(-(age - 30) / 10))

        g = rng.gamma(p["k"], 1 / p["k"])
        dem = int(rng.poisson(max(lam, 0) * g))
        dem += ANOMALIES.get((p["id"], dt), 0)
        out.append((dem, reg, ptype, disc))
    return out


# ---------------------------------------------------------------------------
# Inventory simulation (store's existing reorder-point policy)
# ---------------------------------------------------------------------------
def round_pack(x, pack):
    return max(pack, int(math.ceil(x / pack) * pack))


def simulate_inventory(p, dates, demand):
    lead, shelf, pack = p["lead"], p["shelf"], p["pack"]
    n = len(dates)
    idx = {dt: i for i, dt in enumerate(dates)}
    preorders = {idx[o]: q for pid, o, q in FESTIVE_PREORDERS if pid == p["id"] and o in idx}
    disruption = DISRUPTIONS.get(p["id"])

    def set_params(avg):
        avg = max(avg, 0.3)
        rl = int(math.ceil(avg * (lead + SAFETY_SCALE * p["safety"])))
        rq = round_pack(avg * p["cover"], pack)
        return rl, rq

    init_avg = np.mean([x[0] for x in demand[:28]])
    reorder_level, reorder_qty = set_params(init_avg)
    batches = deque([[reorder_level + reorder_qty // 2, -1]])      # [qty, received_idx]
    arrivals = {}
    sold_hist = []
    rows = []

    for i, dt in enumerate(dates):
        if dt.day == 1 and i >= 28:                                   # monthly parameter review
            reorder_level, reorder_qty = set_params(np.mean(sold_hist[-28:]))

        opening = sum(b[0] for b in batches)
        received = arrivals.pop(i, 0)
        if received:
            batches.append([received, i])
        available = opening + received

        dem = demand[i][0]
        sold = min(dem, available)
        left = sold
        while left > 0:
            take = min(left, batches[0][0])
            batches[0][0] -= take
            left -= take
            if batches[0][0] == 0:
                batches.popleft()

        wasted = 0
        if shelf <= 30:                                               # expiry write-offs
            keep = deque()
            for q, r in batches:
                if r >= 0 and i - r >= shelf:
                    wasted += q
                elif r < 0 and i >= shelf:
                    wasted += q
                else:
                    keep.append([q, r])
            batches = keep

        closing = available - sold - wasted
        on_order = sum(arrivals.values())

        order = 0
        if closing + on_order <= reorder_level:
            order = reorder_qty
        if i in preorders:
            order += preorders[i]
        if order:
            arr = i + lead
            if disruption and disruption[0] <= dates[min(arr, n - 1)] <= disruption[1]:
                arr = idx.get(disruption[1] + timedelta(1), n)
            qty = order
            if rng.random() < 0.05:                                   # partial delivery
                qty = int(order * rng.uniform(0.6, 0.9))
            if arr < n:
                arrivals[arr] = arrivals.get(arr, 0) + qty
            on_order += order

        status = "Out of Stock" if closing == 0 else ("Low Stock" if closing <= reorder_level else "In Stock")
        sold_hist.append(sold)
        rows.append({
            "date": dt.isoformat(),
            "product_id": p["id"],
            "product_name": p["name"],
            "category": p["category"],
            "opening_stock": opening,
            "quantity_received": received,
            "quantity_sold": sold,
            "quantity_wasted": wasted,
            "closing_stock": closing,
            "reorder_level": reorder_level,
            "reorder_quantity": reorder_qty,
            "order_placed_qty": order,
            "on_order_qty": on_order,
            "lead_time_days": lead,
            "shelf_life_days": shelf,
            "unit_cost": round(regular_price(p, dt) * COST_RATIO[p["category"]], 2),
            "stock_status": status,
        })
    return rows


# ---------------------------------------------------------------------------
def main():
    calendar = build_calendar()
    sales_rows, inv_rows = [], []
    for p in PRODUCTS:
        start = LAUNCH.get(p["id"], HIST_START)
        dates = daterange(start, HIST_END)
        demand = simulate_demand(p, dates)
        inv = simulate_inventory(p, dates, demand)
        inv_rows.extend(inv)
        for (dem, reg, ptype, disc), r in zip(demand, inv):
            price = round(reg * (1 - disc / 100), 2)
            sales_rows.append({
                "date": r["date"],
                "product_id": p["id"],
                "product_name": p["name"],
                "category": p["category"],
                "units_sold": r["quantity_sold"],
                "regular_price": float(reg),
                "selling_price": price,
                "discount_pct": disc,
                "on_promotion": int(disc > 0),
                "promotion_type": ptype,
                "revenue": round(r["quantity_sold"] * price, 2),
            })

    sales = pd.DataFrame(sales_rows).sort_values(["date", "product_id"])
    inventory = pd.DataFrame(inv_rows).sort_values(["date", "product_id"])
    sales.to_csv(OUT_DIR / "sales.csv", index=False)
    inventory.to_csv(OUT_DIR / "inventory.csv", index=False)
    calendar.to_csv(OUT_DIR / "calendar.csv", index=False)
    print(f"sales.csv      {len(sales):>6} rows")
    print(f"inventory.csv  {len(inventory):>6} rows")
    print(f"calendar.csv   {len(calendar):>6} rows")


if __name__ == "__main__":
    main()
