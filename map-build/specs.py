"""What each hosted layer reads from its GeoPackage and how a delivered row becomes a map row."""
import datetime as dt
import functools
import math
from dataclasses import dataclass, field

# Every staff map user is level 2 or narrower, so no row is wider than staff.
STAFF_LEVEL = 2

EAO_FIELDS = ("TrackID", "ProjectNam", "Proponent", "Category", "Subcategor", "Component", "Number",
              "Label", "Comment", "Sensitived", "SourceofSp", "GISAdjuste", "GISComment", "DateReceiv")

# EAOPoint spells these fields its own way: EAO_FIELDS name -> point column.
EAO_POINT_COLUMNS = {
    "ProjectNam": "Project_Na",
    "Subcategor": "Sub_catego",
    "Number": "Amendment",
    "Sensitived": "Sensitive_",
    "SourceofSp": "Source_of_",
    "GISAdjuste": "GIS_Adjust",
    "GISComment": "GIS_Commen",
    "DateReceiv": "Date_recei",
}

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
    # Row field name -> this layer's column, where the layer spells it differently.
    columns: dict = field(default_factory=dict)

    def read(self, props, name):
        return props.get(self.columns.get(name, name))


@dataclass(frozen=True)
class Spec:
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
        n = float(text(v))
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def date(v, earliest=dt.date(1990, 1, 1)):
    s = text(v)
    try:
        d = dt.date.fromisoformat(s[:10].replace("/", "-")) if s else None
    except ValueError:
        return None
    return d.isoformat() if d and earliest <= d <= dt.date.today() else None


def eao_kind(get, source):
    if source.tag == "poly" and (text(get("Footprint")) or "").lower() == "yes":
        return "footprint"
    if (text(get("Subcategor")) or "").lower() == "amendment":
        return "amendment"
    if (text(get("Component")) or "").lower().startswith("value"):
        return "value_component"
    return "project_component"


def eao_fields(props, source):
    get = functools.partial(source.read, props)
    number_ = text(get("Number"))
    return {
        "kind": eao_kind(get, source),
        "label": text(get("Label")),
        "sourceLayer": source.tag,
        "projectName": text(get("ProjectNam")),
        "proponent": text(get("Proponent")),
        "category": text(get("Category")),
        "subcategory": text(get("Subcategor")),
        "componentType": text(get("Component")),
        "amendmentNumber": None if number_ in ("N/A", "No") else number_,
        "comment": text(get("Comment")),
        "sourceOfSpatial": text(get("SourceofSp")),
        "sensitive": yes_no(get("Sensitived")) is True,
        "adjusted": yes_no(get("GISAdjuste")) is True,
        "gisComment": text(get("GISComment")),
        "dateReceived": date(get("DateReceiv")),
    }


def pip_fields(props, _source):
    label = number(props.get("CNSLTN_AREA_LABEL"))
    return {
        "kind": "consultation_area",
        # The source name keeps meaningful trailing spaces, so it is not trimmed.
        "label": props.get("CNSLTN_AREA_NAME"),
        "areaLabel": None if label is None else int(label),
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
        sources=(
            SourceLayer("EAOPoly", "GlobalID", EAO_FIELDS + ("Footprint",), "poly"),
            SourceLayer("EAOLine", "GlobalID_1", EAO_FIELDS, "line"),
            SourceLayer("EAOPoint", "GlobalID", tuple(EAO_POINT_COLUMNS.get(f, f) for f in EAO_FIELDS), "point",
                        EAO_POINT_COLUMNS),
        ),
        linked=True,
        row_fields=eao_fields,
        # `sensitive` lets the map hide those features by default.
        tile_fields=("projectId", "kind", "label", "sensitive"),
    ),
    "pip-consultation-areas": Spec(
        sources=(SourceLayer("FirstNationsOutlines", "CNSLTN_AREA_GUID",
                             PIP_FIELDS + tuple(PIP_CONTACT_FIELDS)),),
        linked=False,
        row_fields=pip_fields,
        tile_fields=("label",),
    ),
}
