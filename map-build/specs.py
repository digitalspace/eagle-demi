"""What each hosted layer reads from its GeoPackage and how a delivered row becomes a map row."""
import datetime as dt
from dataclasses import dataclass

# Every staff map user is level 2 or narrower, so no row is wider than staff.
STAFF_LEVEL = 2

EAO_FIELDS = ("TrackID", "ProjectNam", "Proponent", "Category", "Subcategor", "Component", "Number",
              "Label", "Comment", "Sensitived", "SourceofSp", "GISAdjuste", "GISComment", "DateReceiv")

PIP_FIELDS = ("CNSLTN_AREA_GUID", "CNSLTN_AREA_NAME", "CNSLTN_AREA_LABEL", "CNSLTN_AREA_MAPSOURCE",
              "CNSLTN_AREA_VERIFIED_IND", "CNSLTN_AREA_LOW_CONFIDENCE_IND", "CNSLTN_AREA_SENSITIVITY",
              "CNSLTN_AREA_ASSERTED_AGG_IND", "CNSLTN_AREA_UPDATE_DATE", "CONTACT_TYPE", "FEATURE_CODE",
              "FEATURE_AREA_SQM", "FEATURE_LENGTH_M")

# Delivered contact field -> contacts[] key. Comments and private fields are never read.
PIP_CONTACT_FIELDS = {
    "CONTACT_GUID": "contactGuid",
    "ORGANIZATION_TYPE": "organizationType",
    "CONTACT_ORGANIZATION_NAME": "organizationName",
    "CONTACT_NAME": "contactName",
    "CONTACT_ADDRESS": "address",
    "CONTACT_CITY": "city",
    "CONTACT_PROVINCE": "province",
    "CONTACT_POSTAL_CODE": "postalCode",
    "CONTACT_PHONE_NUMBER": "phoneNumber",
}


@dataclass(frozen=True)
class SourceLayer:
    name: str
    id_field: str
    fields: tuple
    tag: str = ""


@dataclass(frozen=True)
class Spec:
    key: str
    sources: tuple
    linked: bool
    row_fields: object
    # Attributes baked into the staff archive besides `id`; everything else stays in the rows.
    tile_fields: tuple


def text(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def yes_no(v):
    s = (text(v) or "").lower()
    return True if s in ("yes", "y") else False if s in ("no", "n") else None


def number(v):
    try:
        return float(v) if text(v) is not None else None
    except ValueError:
        return None


def date(v, earliest=dt.date(1990, 1, 1)):
    s = text(v)
    try:
        d = dt.date.fromisoformat(s[:10].replace("/", "-")) if s else None
    except ValueError:
        return None
    return d.isoformat() if d and earliest <= d <= dt.date.today() else None


def eao_kind(props, source):
    if source.tag == "poly" and (text(props.get("Footprint")) or "").lower() == "yes":
        return "footprint"
    if (text(props.get("Subcategor")) or "").lower() == "amendment":
        return "amendment"
    if (text(props.get("Component")) or "").lower().startswith("value"):
        return "value_component"
    return "project_component"


def eao_fields(props, source):
    number_ = text(props.get("Number"))
    return {
        "kind": eao_kind(props, source),
        "label": text(props.get("Label")),
        "sourceLayer": source.tag,
        "projectName": text(props.get("ProjectNam")),
        "proponent": text(props.get("Proponent")),
        "category": text(props.get("Category")),
        "subcategory": text(props.get("Subcategor")),
        "componentType": text(props.get("Component")),
        "amendmentNumber": None if number_ in ("N/A", "No") else number_,
        "comment": text(props.get("Comment")),
        "sourceOfSpatial": text(props.get("SourceofSp")),
        "sensitive": yes_no(props.get("Sensitived")) is True,
        "adjusted": yes_no(props.get("GISAdjuste")) is True,
        "gisComment": text(props.get("GISComment")),
        "dateReceived": date(props.get("DateReceiv")),
    }


def pip_fields(props, _source):
    label = props.get("CNSLTN_AREA_LABEL")
    return {
        "kind": "consultation_area",
        # The source name keeps meaningful trailing spaces, so it is not trimmed.
        "label": props.get("CNSLTN_AREA_NAME"),
        "areaLabel": int(number(label)) if number(label) is not None else None,
        "mapSource": text(props.get("CNSLTN_AREA_MAPSOURCE")),
        "verified": yes_no(props.get("CNSLTN_AREA_VERIFIED_IND")),
        "lowConfidence": yes_no(props.get("CNSLTN_AREA_LOW_CONFIDENCE_IND")),
        "sensitivity": text(props.get("CNSLTN_AREA_SENSITIVITY")),
        "assertedAggregate": yes_no(props.get("CNSLTN_AREA_ASSERTED_AGG_IND")),
        "updateDate": date(props.get("CNSLTN_AREA_UPDATE_DATE"), dt.date.min),
        "contactType": text(props.get("CONTACT_TYPE")),
        "featureCode": text(props.get("FEATURE_CODE")),
        "areaSqm": number(props.get("FEATURE_AREA_SQM")),
        "perimeterM": number(props.get("FEATURE_LENGTH_M")),
    }


def pip_contact(props):
    return {key: text(props.get(field)) for field, key in PIP_CONTACT_FIELDS.items()}


SPECS = {
    "eao-project-features": Spec(
        key="eao-project-features",
        sources=(
            SourceLayer("EAOPoly", "GlobalID", EAO_FIELDS + ("Footprint",), "poly"),
            SourceLayer("EAOLine", "GlobalID_1", EAO_FIELDS, "line"),
            SourceLayer("EAOPoint", "GlobalID", EAO_FIELDS, "point"),
        ),
        linked=True,
        row_fields=eao_fields,
        # `sensitive` lets the map hide those features by default.
        tile_fields=("projectId", "kind", "label", "sensitive"),
    ),
    "pip-consultation-areas": Spec(
        key="pip-consultation-areas",
        sources=(SourceLayer("FirstNationsOutlines", "CNSLTN_AREA_GUID",
                             PIP_FIELDS + tuple(PIP_CONTACT_FIELDS)),),
        linked=False,
        row_fields=pip_fields,
        tile_fields=("label",),
    ),
}
