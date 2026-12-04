"""OpenStreetMap via the Overpass API (ODbL 1.0).

Finds businesses with a website tag inside the project's areas. Usage rules:
  * disabled until an operator approves the source policy (it ships UNREVIEWED);
  * prefer a self-hosted Overpass instance (``config.endpoint``) for volume;
  * without one, the public instances are tried in turn: when one is down or busy
    the next answers, and the one that answered is asked first for the next area
    (``config.fallbackEndpoints`` names the mirrors of a configured endpoint);
  * one query per area, spaced by the source rate limit, with a server timeout;
  * ODbL requires attribution ("© OpenStreetMap contributors") and share-alike
    for derived databases; the licence is stored on every record.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator
from typing import Any

import httpx

from ..net import PolicyStop, make_client
from ..safety import validate_url
from .base import CompanyRecord, Scope, ScopeArea, SourceAdapter, SourcePolicy

# Public instances carrying the whole planet, main instance first.
DEFAULT_ENDPOINTS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
)
DEFAULT_ENDPOINT = DEFAULT_ENDPOINTS[0]
AREA_ATTEMPTS = 2
AREA_RETRY_SECONDS = 60.0

# Internal sector code -> OSM tag filters. Unlisted sectors fall back to generic business tags.
SECTOR_TAGS: dict[str, list[str]] = {
    "it-software": ['["office"="it"]', '["office"="telecommunication"]'],
    "construction": ['["craft"~"builder|carpenter|electrician|plumber|roofer|painter|tiler|hvac|insulation|plasterer"]', '["office"="construction_company"]'],
    "manufacturing": ['["industrial"]', '["man_made"="works"]', '["craft"~"metal_construction|joiner|electronics_repair"]'],
    "healthcare": ['["healthcare"]', '["amenity"~"clinic|dentist|doctors"]'],
    "education": ['["amenity"~"school|college|university|driving_school|language_school"]'],
    "retail-ecommerce": ['["shop"]'],
    "logistics-transport": ['["office"="logistics"]', '["industrial"="warehouse"]', '["office"="moving_company"]'],
    "finance-insurance": ['["office"~"financial|insurance|accountant|tax_advisor"]', '["amenity"="bank"]'],
    "real-estate": ['["office"~"estate_agent|property_management"]'],
    "hospitality-tourism": ['["tourism"~"hotel|hostel|guest_house"]', '["amenity"~"restaurant|cafe"]', '["office"="travel_agent"]'],
    "energy-utilities": ['["office"="energy_supplier"]', '["power"="plant"]'],
    "professional-services": ['["office"~"lawyer|accountant|consulting|architect|engineer|advertising_agency|employment_agency"]'],
    "agriculture-food": ['["craft"~"brewery|winery|bakery|confectionery"]', '["landuse"="farmyard"]'],
    "automotive": ['["shop"~"car|car_repair|car_parts|tyres"]'],
    "media-communications": ['["office"~"newspaper|publisher|telecommunication"]'],
    "wholesale-distribution": ['["shop"="wholesale"]', '["office"="company"]["company"="wholesale"]'],
}
GENERIC = ['["office"]', '["craft"]', '["shop"]', '["industrial"]']

# Project include-keyword term -> precise OSM tag filters. A sector is too broad for
# niche products (agriculture-food would return every brewery and bakery), so when a
# project's keywords name a product listed here, these filters replace the sector ones.
# A name pattern alone would scan every named object in a country (too slow for a
# public Overpass server), so it is anchored to rarer business keys; restaurants,
# hotels and shops do not carry these keys.
_OLIVE_NAMES = "olive oil|oil mill|olivar|oleific|oleícola|oleicola|frantoio|almazara|aceite|azeite|lagar|huile d.olive|huilerie|moulin à huile|zeytinya|ελαιο"
KEYWORD_TAGS: dict[str, list[str]] = {
    "olive": [
        '["craft"="oil_mill"]',
        '["product"~"olive",i]',
        '["produce"~"olive",i]',
        *(f'[{key}]["name"~"{_OLIVE_NAMES}",i]' for key in ('"craft"', '"man_made"="works"', '"industrial"', '"office"="company"')),
    ],
    "frantoio": ['["craft"="oil_mill"]'],
    "oil mill": ['["craft"="oil_mill"]'],
}


def _keyword_filters(keywords: list[str]) -> list[str]:
    chosen: list[str] = []
    for keyword in keywords:
        text = keyword.lower()
        for term, tags in KEYWORD_TAGS.items():
            if term in text:
                chosen.extend(tag for tag in tags if tag not in chosen)
    return chosen


def _filters(scope: Scope) -> list[str]:
    by_keyword = _keyword_filters(scope.keywords)
    if by_keyword:
        return by_keyword
    sectors = {code.split(".")[0] for code in scope.sector_codes}
    chosen: list[str] = []
    for sector in sorted(sectors):
        chosen.extend(SECTOR_TAGS.get(sector, []))
    return chosen or GENERIC


def _area_clause(area: ScopeArea) -> tuple[str, str] | None:
    """Return (prelude, selector-suffix) for one area."""
    if area.level in {"CITY", "POINT"} and area.latitude is not None and area.longitude is not None:
        radius = int((area.radius_km or 10) * 1000)
        return "", f"(around:{radius},{area.latitude},{area.longitude})"
    if area.level in {"COUNTRY", "REGION", "POSTAL"} and area.country:
        if area.level == "REGION" and area.name:
            escaped = area.name.replace('"', "")
            return f'area["ISO3166-1"="{area.country}"]->.c;area(area.c)["name"="{escaped}"]["boundary"="administrative"]->.a;', "(area.a)"
        return f'area["ISO3166-1"="{area.country}"][admin_level=2]->.a;', "(area.a)"
    return None


def build_query(area: ScopeArea, filters: list[str], limit: int, timeout: int) -> str | None:
    clause = _area_clause(area)
    if clause is None:
        return None
    prelude, suffix = clause
    parts = []
    for tag in filters:
        for kind in ("node", "way"):
            parts.append(f'{kind}{tag}["name"]["website"]{suffix};')
            parts.append(f'{kind}{tag}["name"]["contact:website"]{suffix};')
    return f"[out:json][timeout:{timeout}][maxsize:268435456];{prelude}({''.join(parts)});out center tags {limit};"


def _label(tags: dict[str, str]) -> str | None:
    for key in ("craft", "office", "shop", "industrial", "healthcare", "amenity", "tourism"):
        if key in tags:
            return f"{key}={tags[key]}"
    return None


def _email(tags: dict[str, str]) -> str | None:
    """The first address of an email tag ("a@x.se;b@x.se" lists several)."""
    value = tags.get("email") or tags.get("contact:email") or ""
    first = re.split(r"[;,\s]+", value.strip())[0]
    return first[:320] if "@" in first else None


def to_record(element: dict[str, Any], licence: str | None) -> CompanyRecord | None:
    tags: dict[str, str] = element.get("tags") or {}
    name = tags.get("name")
    website = tags.get("website") or tags.get("contact:website")
    if not name or not website:
        return None
    lat = element.get("lat") or (element.get("center") or {}).get("lat")
    lon = element.get("lon") or (element.get("center") or {}).get("lon")
    kind = element.get("type", "node")
    street = " ".join(x for x in (tags.get("addr:street"), tags.get("addr:housenumber")) if x)
    # What the place makes or grows ("product=olive_oil") is the only description most
    # OSM businesses have; keyword filters in normalization match against it.
    described = [tags.get("description")] + [f"{key}: {tags[key].replace('_', ' ')}" for key in ("product", "produce") if tags.get(key)]
    description = "; ".join(x for x in described if x) or None
    try:
        return CompanyRecord(
            source_record_id=f"{kind}/{element.get('id')}",
            source_url=f"https://www.openstreetmap.org/{kind}/{element.get('id')}",
            name=name[:300],
            website=website,
            description=description[:5000] if description else None,
            country=(tags.get("addr:country") or None),
            city=tags.get("addr:city"),
            postal_code=tags.get("addr:postcode"),
            address=street or None,
            phone=tags.get("phone") or tags.get("contact:phone"),
            email=_email(tags),
            latitude=lat,
            longitude=lon,
            industry_label=_label(tags),
            raw={"tags": tags},
            licence=licence or "ODbL 1.0",
        )
    except ValueError:
        return None


def _elements(response: httpx.Response) -> list[dict[str, Any]] | None:
    """The elements of a real answer; None for an error page or a query the server gave up on."""
    try:
        body = response.json()
    except ValueError:
        return None  # instances report a broken database as an HTML page with status 200
    if not isinstance(body, dict):
        return None
    elements: list[dict[str, Any]] = body.get("elements") or []
    if not elements and "error" in str(body.get("remark") or "").lower():
        return None  # "runtime error: Query timed out ..." comes with status 200 too
    return elements


class OverpassAdapter(SourceAdapter):
    source_name = "osm_overpass"

    def __init__(self, config: dict[str, Any], policy: dict[str, Any]) -> None:
        super().__init__(config, policy)
        self._preferred = 0  # index of the instance that answered last

    async def search(self, query: dict[str, Any], scope: Scope, filters: dict[str, Any], limit: int) -> AsyncIterator[CompanyRecord]:
        if scope.worldwide:
            raise PolicyStop("overpass_requires_bounded_area")
        endpoints = self._endpoints()
        for endpoint in endpoints:
            validate_url(endpoint)
        timeout = int(self.config.get("timeoutSeconds") or 60)
        rpm = int((self.policy.get("rateLimit") or {}).get("requestsPerMinute") or 2)
        tag_filters = _filters(scope)
        emitted = 0
        seen: set[str] = set()
        self.skipped_areas.clear()
        async with make_client(timeout=timeout + 15) as client:
            for index, area in enumerate(scope.areas):
                q = build_query(area, tag_filters, max(1, limit - emitted), timeout)
                if q is None:
                    continue
                if index:
                    await asyncio.sleep(60 / max(rpm, 1))
                elements = await self._fetch_area(client, endpoints, q)
                if elements is None:
                    # A busy public server must not cost the whole multi-country run:
                    # skip this area, keep going, and report it (the run ends PARTIAL).
                    self.skipped_areas.append(area.country or area.name or area.level)
                    continue
                for element in elements:
                    record = to_record(element, self.policy.get("licence"))
                    if record is None or record.source_record_id in seen:
                        continue
                    if record.country is None and area.country:
                        record.country = area.country
                    seen.add(record.source_record_id)
                    yield record
                    emitted += 1
                    if emitted >= limit:
                        return
        if self.skipped_areas and not emitted:
            # Nothing came back at all: let the runner retry the run later.
            raise httpx.TransportError(f"overpass unavailable for all areas: {', '.join(self.skipped_areas)}")

    def _endpoints(self) -> list[str]:
        """The configured instance and its mirrors, or the public instances when none is configured."""
        configured = self.config.get("endpoint") or self.policy.get("baseUrl")
        extra = self.config.get("fallbackEndpoints")
        listed = [configured, *(extra if isinstance(extra, list) else [])] if configured else list(DEFAULT_ENDPOINTS)
        return list(dict.fromkeys(str(url) for url in listed if url))

    async def _fetch_area(self, client: httpx.AsyncClient, endpoints: list[str], query: str) -> list[dict[str, Any]] | None:
        """One area's elements from the first instance that answers; None if all stay unavailable.

        Every instance is asked in turn, starting with the one that answered last; the whole
        round is repeated once after a pause. An instance that is down, busy, refusing or
        answering with an error page only costs a move to the next one.
        """
        refusals: dict[str, int] = {}
        for attempt in range(AREA_ATTEMPTS):
            if attempt:
                await asyncio.sleep(AREA_RETRY_SECONDS)
            for offset in range(len(endpoints)):
                index = (self._preferred + offset) % len(endpoints)
                endpoint = endpoints[index]
                try:
                    response = await client.post(endpoint, data={"data": query})
                except httpx.TransportError:
                    refusals.pop(endpoint, None)
                    continue
                if response.status_code in {429, 403}:
                    refusals[endpoint] = response.status_code
                    continue
                refusals.pop(endpoint, None)
                if response.status_code == 400:
                    response.raise_for_status()  # a malformed query is our bug, not an outage
                if response.status_code != 200:
                    continue
                elements = _elements(response)
                if elements is None:
                    continue
                self._preferred = index
                return elements
        if len(refusals) == len(endpoints):
            # Every instance refuses us: that is a policy matter, not a busy server.
            raise PolicyStop(f"overpass_http_{max(refusals.values())}")
        return None

    async def get_policy(self) -> SourcePolicy:
        return SourcePolicy(
            source_type="DIRECTORY",
            terms_url="https://wiki.openstreetmap.org/wiki/Overpass_API",
            licence="ODbL 1.0",
            permitted_use="Open data under ODbL; attribution and share-alike apply to derived databases.",
            attribution="© OpenStreetMap contributors",
            requests_per_minute=int((self.policy.get("rateLimit") or {}).get("requestsPerMinute") or 2),
            retention_days=None,
            automated_access=bool(self.policy.get("automatedAccessAllowed")),
            commercial_reuse=bool(self.policy.get("commercialReuseAllowed")),
        )
