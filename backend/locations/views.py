import json
import math
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from django.core.cache import cache

from rest_framework.response import Response
from rest_framework.views import APIView

from locations.models import StoreLocation

USER_AGENT = "SriMahalakshmiStores/1.0 (contact@srimahalakshmistores.in)"
PHOTON_REVERSE = "https://photon.komoot.io/reverse"
PHOTON_SEARCH = "https://photon.komoot.io/api/"
NOMINATIM_REVERSE = "https://nominatim.openstreetmap.org/reverse"


def _pick_address_field(address: dict, *keys: str) -> str:
    for key in keys:
        value = address.get(key)
        if value:
            return str(value)
    return ""


def _fetch_json(url: str, *, timeout: int = 5) -> dict | list | None:
    try:
        req = Request(url, headers={"User-Agent": USER_AGENT})
        with urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode())
    except Exception:
        return None


def _haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    lat1r = math.radians(lat1)
    lat2r = math.radians(lat2)
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1r) * math.cos(lat2r) * math.sin(dlng / 2) ** 2
    return 2 * 6371 * math.asin(math.sqrt(h))


def _normalize_area_name(name: str) -> str:
    cleaned = re.sub(r"\s+", " ", name.strip())
    lowered = cleaned.lower()
    replacements = {
        "k.r pura": "KR Puram",
        "k r pura": "KR Puram",
        "kr pura": "KR Puram",
        "bengaluru urban": "Bengaluru",
        "bangalore": "Bengaluru",
    }
    return replacements.get(lowered, cleaned)


def _unique_parts(*parts: str) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for part in parts:
        normalized = _normalize_area_name(part)
        if not normalized:
            continue
        key = normalized.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(normalized)
    return result


def _photon_reverse(lat: float, lng: float) -> dict | None:
    params = urlencode({"lat": lat, "lon": lng})
    data = _fetch_json(f"{PHOTON_REVERSE}?{params}")
    if not isinstance(data, dict):
        return None
    features = data.get("features") or []
    if not features:
        return None
    return features[0].get("properties") or None


def _photon_nearby_cross(lat: float, lng: float, area_hint: str = "") -> tuple[str, float]:
    """Find the nearest named cross street within ~1 km."""
    queries = []
    if area_hint:
        queries.append(f"cross {area_hint}")
    queries.append("cross")

    best_name = ""
    best_km = 999.0
    for query in queries:
        params = urlencode({"q": query, "lat": lat, "lon": lng, "limit": 25})
        data = _fetch_json(f"{PHOTON_SEARCH}?{params}")
        if not isinstance(data, dict):
            continue
        for feature in data.get("features") or []:
            props = feature.get("properties") or {}
            name = str(props.get("name") or props.get("street") or "").strip()
            if not name or "cross" not in name.lower():
                continue
            coords = (feature.get("geometry") or {}).get("coordinates") or []
            if len(coords) < 2:
                continue
            km = _haversine_km(lat, lng, coords[1], coords[0])
            if km < best_km:
                best_km = km
                best_name = name
        if best_name and best_km < 0.5:
            break
    return best_name, best_km


def _nominatim_reverse(lat: float, lng: float) -> dict | None:
    params = urlencode({
        "lat": lat,
        "lon": lng,
        "format": "jsonv2",
        "addressdetails": 1,
        "extratags": 1,
        "namedetails": 1,
        "zoom": 18,
    })
    return _fetch_json(f"{NOMINATIM_REVERSE}?{params}")


def _resolve_location(lat: float, lng: float) -> dict:
    # Photon and Nominatim are independent — fetch both in parallel.
    with ThreadPoolExecutor(max_workers=2) as executor:
        photon_future = executor.submit(_photon_reverse, lat, lng)
        nominatim_future = executor.submit(_nominatim_reverse, lat, lng)
        photon = photon_future.result() or {}
        nominatim = nominatim_future.result()

    street = ""
    if photon.get("name") and photon.get("osm_key") == "highway":
        street = str(photon["name"]).strip()
    elif photon.get("street"):
        street = str(photon["street"]).strip()
    elif photon.get("name") and photon.get("type") == "street":
        street = str(photon["name"]).strip()

    locality = _normalize_area_name(str(photon.get("locality") or ""))
    district = _normalize_area_name(str(photon.get("district") or ""))
    city = _normalize_area_name(
        str(photon.get("city") or photon.get("county") or photon.get("state_district") or "")
    )
    if city and any(token in city.lower() for token in (" east", " west", " north", " south", "corporation")):
        city = "Bengaluru"
    state = str(photon.get("state") or "").strip()
    postcode = str(photon.get("postcode") or "").strip()

    address = (nominatim or {}).get("address") or {}

    if not street:
        house = _pick_address_field(address, "house_number")
        building = _pick_address_field(address, "building", "amenity", "shop", "office")
        road = _pick_address_field(
            address,
            "road",
            "pedestrian",
            "footway",
            "residential",
            "path",
            "cycleway",
            "neighbourhood",
        )
        if house and road:
            street = f"{house} {road}".strip()
        elif building and road:
            street = f"{building}, {road}"
        else:
            street = road or building

    suburb = _normalize_area_name(
        _pick_address_field(address, "suburb", "neighbourhood", "quarter", "hamlet")
    )
    neighbourhood = _normalize_area_name(_pick_address_field(address, "neighbourhood", "quarter", "hamlet"))
    if not locality:
        locality = neighbourhood or suburb
    if not district:
        district = suburb
    if not city:
        city = _normalize_area_name(
            _pick_address_field(
                address,
                "city",
                "town",
                "village",
                "municipality",
                "state_district",
                "county",
            )
        )
    if city and ("east" in city.lower() or "west" in city.lower() or "corporation" in city.lower()):
        city = _normalize_area_name(
            _pick_address_field(address, "city", "city_district", "state_district")
        ) or "Bengaluru"
    if not state:
        state = _pick_address_field(address, "state")
    if not postcode:
        postcode = _pick_address_field(address, "postcode")
    # Nominatim postcodes are more reliable than Photon's (Photon sometimes
    # returns the pincode of a same-named place elsewhere, e.g. 573201 for
    # a KR Puram in another district instead of Bengaluru's 560036).
    nominatim_postcode = _pick_address_field(address, "postcode")
    if nominatim_postcode:
        postcode = nominatim_postcode

  # When reverse geocode only finds an area name, try the nearest cross street.
    if not street or street.casefold() in {district.casefold(), locality.casefold(), suburb.casefold()}:
        cross_hint = locality or district or suburb
        cross_name, cross_km = _photon_nearby_cross(lat, lng, cross_hint)
        if cross_name and cross_km <= 0.4:
            street = cross_name

    # Nearest named feature from Nominatim (zoom=18) — a genuine nearby
    # landmark (college, temple, PG, shop…) when it isn't just the street/area.
    poi_landmark = str((nominatim or {}).get("name") or "").strip()
    known_parts = {p.casefold() for p in (street, locality, district, suburb) if p}
    if not poi_landmark or poi_landmark.casefold() in known_parts:
        poi_landmark = ""

    area_parts = _unique_parts(locality, district, suburb)
    area = ", ".join(area_parts)

    display_name = str((nominatim or {}).get("display_name") or "").strip()

    if street:
        label_parts = _unique_parts(street, district, city, suburb, locality)
        label = ", ".join(label_parts[:3]) if len(label_parts) >= 2 else street
    elif area and city and area != city:
        label = f"{area}, {city}"
    elif street:
        label = street
    elif area:
        label = area
    elif city:
        label = city
    else:
        label = display_name.split(",")[0] if display_name else "Current location"

    if display_name and (not street or len(label) < 18):
        label = display_name

    line1 = street or (area_parts[0] if area_parts else label.split(",")[0])
    line2_parts = [part for part in area_parts if part.casefold() != line1.casefold()]
    line2 = ", ".join(line2_parts)

    detail_parts = _unique_parts(
        street,
        *(["Near " + poi_landmark] if poi_landmark else []),
        *area_parts,
        city,
        state,
        postcode,
    )

    return {
        "label": label,
        "detail": " · ".join(detail_parts),
        "street": street or None,
        "suburb": district or suburb or locality or None,
        "city": city or None,
        "state": state or None,
        "pincode": postcode or None,
        "line1": line1,
        "line2": line2 or None,
        "landmark": poi_landmark
        or (locality if locality and locality not in {line1, line2} else None),
        "latitude": lat,
        "longitude": lng,
    }


def _photon_forward_pincode(pincode: str) -> tuple[float, float] | None:
    """Resolve an Indian pincode to approximate coordinates."""
    if not re.fullmatch(r"\d{6}", pincode):
        return None
    params = urlencode({"q": f"{pincode} India", "limit": 15})
    data = _fetch_json(f"{PHOTON_SEARCH}?{params}")
    if not isinstance(data, dict):
        return None
    for feature in data.get("features") or []:
        props = feature.get("properties") or {}
        postcode = str(props.get("postcode") or "").strip()
        if postcode != pincode:
            continue
        coords = (feature.get("geometry") or {}).get("coordinates") or []
        if len(coords) >= 2:
            return float(coords[1]), float(coords[0])
    # Fallback: first result in India with a postcode
    for feature in data.get("features") or []:
        props = feature.get("properties") or {}
        if str(props.get("countrycode") or "").lower() not in {"", "in"}:
            continue
        coords = (feature.get("geometry") or {}).get("coordinates") or []
        if len(coords) >= 2:
            return float(coords[1]), float(coords[0])
    return None


def _photon_search_places(query: str, lat: float | None = None, lng: float | None = None, limit: int = 8) -> list[dict]:
    params = {"q": query, "limit": limit, "countrycode": "in"}
    if lat is not None and lng is not None:
        params["lat"] = lat
        params["lon"] = lng
    data = _fetch_json(f"{PHOTON_SEARCH}?{urlencode(params)}")
    if not isinstance(data, dict):
        return []

    features = data.get("features") or []
    if lat is not None and lng is not None:
        def _bias_distance(feature):
            coords = (feature.get("geometry") or {}).get("coordinates") or []
            if len(coords) < 2:
                return 999999.0
            return _haversine_km(lat, lng, float(coords[1]), float(coords[0]))

        features = sorted(features, key=_bias_distance)

    results = []
    for feature in features:
        props = feature.get("properties") or {}
        coords = (feature.get("geometry") or {}).get("coordinates") or []
        if len(coords) < 2:
            continue
        street = " ".join(
            part
            for part in [
                str(props.get("housenumber") or "").strip(),
                str(props.get("street") or "").strip(),
            ]
            if part
        ) or str(props.get("name") or "").strip()
        district = _normalize_area_name(str(props.get("district") or props.get("locality") or ""))
        city = _normalize_area_name(
            str(props.get("city") or props.get("county") or props.get("state_district") or "")
        )
        state = str(props.get("state") or "").strip()
        postcode = str(props.get("postcode") or "").strip()
        label_parts = _unique_parts(street, district, city)
        label = ", ".join(label_parts[:3]) if label_parts else str(props.get("name") or "Place")
        detail = " · ".join(_unique_parts(street, district, city, state, postcode))
        results.append(
            {
                "label": label,
                "detail": detail,
                "lat": float(coords[1]),
                "lng": float(coords[0]),
                "pincode": postcode or None,
                "city": city or None,
                "state": state or None,
            }
        )
    return results


def _nominatim_search_places(
    query: str, lat: float | None = None, lng: float | None = None, limit: int = 8
) -> list[dict]:
    """Fallback place search via Nominatim (better for POI/PG/shop names)."""
    params_dict = {
        "q": query,
        "format": "jsonv2",
        "addressdetails": 1,
        "limit": limit,
        "countrycodes": "in",
        "accept-language": "en",
    }
    if lat is not None and lng is not None:
        # Bias (don't bound) results toward the user's current area.
        params_dict["viewbox"] = f"{lng - 0.1},{lat + 0.07},{lng + 0.1},{lat - 0.07}"
        params_dict["bounded"] = 0
    params = urlencode(params_dict)
    data = _fetch_json(f"https://nominatim.openstreetmap.org/search?{params}")
    if not isinstance(data, list):
        return []

    results = []
    for item in data:
        try:
            lat = float(item.get("lat"))
            lng = float(item.get("lon"))
        except (TypeError, ValueError):
            continue
        address = item.get("address") or {}
        road = _pick_address_field(address, "road", "pedestrian", "footway")
        house = _pick_address_field(address, "house_number")
        street = f"{house} {road}".strip() if house and road else road
        name = str(item.get("name") or "").strip()
        suburb = _normalize_area_name(
            _pick_address_field(address, "suburb", "neighbourhood", "quarter")
        )
        city = _normalize_area_name(
            _pick_address_field(address, "city", "town", "village", "county", "state_district")
        )
        state = _pick_address_field(address, "state")
        postcode = _pick_address_field(address, "postcode")
        label_parts = _unique_parts(street or name, suburb, city)
        label = ", ".join(label_parts[:3]) if label_parts else (item.get("display_name") or "Place")
        detail = " · ".join(_unique_parts(street or name, suburb, city, state, postcode))
        results.append(
            {
                "label": label,
                "detail": detail,
                "lat": lat,
                "lng": lng,
                "pincode": postcode or None,
                "city": city or None,
                "state": state or None,
            }
        )
    return results


class GeocodeSearchView(APIView):
    """Place search for the location picker (Photon, India-biased)."""

    def get(self, request):
        query = str(request.query_params.get("q") or "").strip()
        if len(query) < 3:
            return Response([])

        lat = lng = None
        try:
            if request.query_params.get("lat") and request.query_params.get("lng"):
                lat = float(request.query_params["lat"])
                lng = float(request.query_params["lng"])
        except (TypeError, ValueError):
            lat = lng = None

        cache_key = f"geocode:search:v4:{query.lower()}:{round(lat, 2) if lat is not None else ''}:{round(lng, 2) if lng is not None else ''}"
        try:
            cached = cache.get(cache_key)
        except Exception:
            cached = None
        if cached is not None:
            return Response(cached)

        results = _photon_search_places(query, lat, lng)

        def _nearest_km(items):
            if lat is None or lng is None or not items:
                return None
            return min(_haversine_km(lat, lng, r["lat"], r["lng"]) for r in items)

        nearest = _nearest_km(results)
        if not results or (nearest is not None and nearest > 25):
            # Photon found nothing nearby (common for exact POI names) — merge Nominatim.
            extra = _nominatim_search_places(query, lat, lng)
            seen = {r["label"].casefold() for r in results}
            results = results + [r for r in extra if r["label"].casefold() not in seen]
            if lat is not None and lng is not None:
                results.sort(key=lambda r: _haversine_km(lat, lng, r["lat"], r["lng"]))
        try:
            cache.set(cache_key, results, 3600)
        except Exception:
            pass
        return Response(results)


class ForwardGeocodeView(APIView):
    """Resolve a pincode to approximate coordinates for map placement."""

    def get(self, request):
        pincode = str(request.query_params.get("pincode") or "").strip()
        if not re.fullmatch(r"\d{6}", pincode):
            return Response({"detail": "Enter a valid 6-digit pincode."}, status=400)

        store = StoreLocation.objects.filter(is_active=True, pincode=pincode).first()
        if store:
            return Response({
                "latitude": store.latitude,
                "longitude": store.longitude,
                "source": "store",
                "label": f"{store.city} {pincode}",
            })

        coords = _photon_forward_pincode(pincode)
        if not coords:
            return Response({"detail": "Could not locate this pincode."}, status=404)
        return Response({
            "latitude": coords[0],
            "longitude": coords[1],
            "source": "geocode",
            "label": f"Pincode {pincode}",
        })


class ReverseGeocodeView(APIView):
    """Resolve GPS coordinates to a street-level label via Photon + OpenStreetMap."""

    def get(self, request):
        lat = request.query_params.get("lat")
        lng = request.query_params.get("lng")
        if not lat or not lng:
            return Response({"detail": "lat and lng are required."}, status=400)

        try:
            lat_f = float(lat)
            lng_f = float(lng)
        except (TypeError, ValueError):
            return Response({"detail": "lat and lng must be numbers."}, status=400)

        cache_key = f"geocode:reverse:v4:{round(lat_f, 3)}:{round(lng_f, 3)}"
        try:
            cached = cache.get(cache_key)
        except Exception:
            cached = None
        if cached is not None:
            return Response(cached)

        try:
            result = _resolve_location(lat_f, lng_f)
        except Exception:
            return Response({"detail": "Could not resolve location."}, status=502)

        try:
            cache.set(cache_key, result, 3600)
        except Exception:
            pass
        return Response(result)


class StoreListView(APIView):
    def get(self, request):
        lat = request.query_params.get("lat")
        lng = request.query_params.get("lng")
        stores = StoreLocation.objects.filter(is_active=True)
        results = []
        for s in stores:
            distance = None
            if lat and lng:
                distance = round(_haversine_km(float(lat), float(lng), s.latitude, s.longitude), 2)
            results.append({
                "id": s.id,
                "name": s.name,
                "address_text": s.address_text,
                "city": s.city,
                "state": s.state,
                "pincode": s.pincode,
                "latitude": s.latitude,
                "longitude": s.longitude,
                "phone": s.phone,
                "opening_hours": s.opening_hours,
                "delivery_radius_km": float(s.delivery_radius_km),
                "distance_km": distance,
            })
        if lat and lng:
            results.sort(key=lambda x: x["distance_km"] or 999)
        return Response(results)
