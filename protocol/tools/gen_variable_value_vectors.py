#!/usr/bin/env python3
"""Generate protocol/vectors/variable-values.json: how a typed slot variable's value is read and normalised (4.5.0,
``variable-values.md``), from an independent implementation of that page.

Every case carries a hand-written answer as well; the generator refuses to write a file where its own implementation
disagrees with one, so a vector is never just whatever this code happened to do. The TypeScript Steps core
(``normalizeVariableValue``) and the AirPrompter service's run-start check run every case and must agree.

An outcome is one of:

- ``{"text": "…"}``: the value reads; this text is rendered.
- ``{"absent": true}``: nothing was given (empty or only spaces); an optional variable's default applies, a required
  one is missing.
- ``{"refused": "<reason>"}``: the value cannot be read as the type. The reason is one of ``number``, ``integer``,
  ``boolean``, ``date``, ``date_ambiguous``, ``datetime``, ``email``, ``url``.

Usage::

    $ python3 protocol/tools/gen_variable_value_vectors.py protocol/vectors/variable-values.json
"""
import json
import os
import re
import sys

PROTOCOL = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "VERSION"), encoding="utf-8").read().strip()

TYPES = ["text", "long_text", "number", "integer", "boolean", "date", "datetime", "email", "url"]
MONTHS = {
    "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3, "apr": 4, "april": 4, "may": 5,
    "jun": 6, "june": 6, "jul": 7, "july": 7, "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
    "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
}
WEEKDAY = r"(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day|nesday|sday|urday)?\.?,?\s+)?"
SPACE = " \t\n\r\f\v "


def strip(text):
    return text.strip(SPACE)


def number_text(text):
    """The decimal text of a number, exactly: no float. None when it is not one."""
    s = strip(text)
    if re.fullmatch(r"[+-]?\d{1,3}(,\d{3})+(\.\d*)?", s):
        s = s.replace(",", "")
    m = re.fullmatch(r"([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?", s)
    if not m or not (m.group(2) or m.group(3)):
        return None
    sign, whole, frac, exp = m.group(1), m.group(2) or "", m.group(3) or "", int(m.group(4) or "0")
    if abs(exp) > 308:
        return None
    digits, point = whole + frac, len(whole) + exp
    if point < 0:
        digits, point = "0" * -point + digits, 0
    if point > len(digits):
        digits += "0" * (point - len(digits))
    whole, frac = (digits[:point].lstrip("0") or "0"), digits[point:].rstrip("0")
    out = whole + ("." + frac if frac else "")
    return "-" + out if sign == "-" and out != "0" else out


def leap(year):
    return year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)


def ymd(year, month, day):
    if not (1 <= year <= 9999 and 1 <= month <= 12):
        return None
    days = [31, 29 if leap(year) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
    return f"{year:04d}-{month:02d}-{day:02d}" if 1 <= day <= days else None


TIME = r"(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?\s*([Zz]|[+-]\d{2}(?::?\d{2})?)?"


def time_part(match_groups):
    hh, mm, ss, fraction, zone = match_groups
    if int(hh) > 23 or int(mm) > 59 or (ss is not None and int(ss) > 59):
        return None
    out = f"T{hh}:{mm}:{ss or '00'}{fraction or ''}"
    if zone:
        if zone.upper() == "Z":
            out += "Z"
        else:
            zh, zm = zone[1:3], (zone[3:].lstrip(":") or "00")
            if int(zh) > 23 or int(zm) > 59:
                return None
            out += f"{zone[0]}{zh}:{zm}"
    return out


def read_date(text):
    """(YYYY-MM-DD | None, ambiguous)."""
    s = strip(text)
    m = re.fullmatch(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
    if m:
        return ymd(int(m.group(1)), int(m.group(2)), int(m.group(3))), False
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})[Tt ]" + TIME, s)
    if m:
        return (ymd(int(m.group(1)), int(m.group(2)), int(m.group(3))) if time_part(m.groups()[3:]) else None), False
    m = re.fullmatch(r"(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", s)
    if m:
        a, b, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if a > 12 and b <= 12:
            return ymd(year, b, a), False
        if b > 12 and a <= 12:
            return ymd(year, a, b), False
        if a == b:
            return ymd(year, a, b), False
        return None, a <= 12 and b <= 12
    lower = s.lower()
    m = re.fullmatch(WEEKDAY + r"(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})", lower)
    if m and m.group(2) in MONTHS:
        return ymd(int(m.group(3)), MONTHS[m.group(2)], int(m.group(1))), False
    m = re.fullmatch(WEEKDAY + r"([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})", lower)
    if m and m.group(1) in MONTHS:
        return ymd(int(m.group(3)), MONTHS[m.group(1)], int(m.group(2))), False
    return None, False


def normalize(kind, value):
    if strip(value) == "":
        return {"absent": True}
    if kind in ("text", "long_text"):
        return {"text": value}
    s = strip(value)
    if kind == "number":
        n = number_text(s)
        return {"text": n} if n is not None else {"refused": "number"}
    if kind == "integer":
        n = number_text(s)
        return {"text": n} if n is not None and "." not in n else {"refused": "integer"}
    if kind == "boolean":
        word = s.lower()
        if word in ("yes", "true", "1"):
            return {"text": "yes"}
        if word in ("no", "false", "0"):
            return {"text": "no"}
        return {"refused": "boolean"}
    if kind == "date":
        date, ambiguous = read_date(s)
        return {"text": date} if date else {"refused": "date_ambiguous" if ambiguous else "date"}
    if kind == "datetime":
        m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})[Tt ]" + TIME, s)
        if m:
            date, time = ymd(int(m.group(1)), int(m.group(2)), int(m.group(3))), time_part(m.groups()[3:])
            return {"text": date + time} if date and time else {"refused": "datetime"}
        date, ambiguous = read_date(s)
        return {"text": date + "T00:00:00"} if date else {"refused": "date_ambiguous" if ambiguous else "datetime"}
    if kind == "email":
        return {"text": s} if re.fullmatch(r"[^\s@<>()\[\],;:\"]+@[^\s@<>()\[\],;:\".]+(\.[^\s@<>()\[\],;:\".]+)+", s) else {"refused": "email"}
    if kind == "url":
        return {"text": s} if re.fullmatch(r"(?i:https?)://[^\s/?#@]+(?:@[^\s/?#@]+)?(?:[/?#]\S*)?", s) else {"refused": "url"}
    raise ValueError(kind)


T = lambda text: {"text": text}  # noqa: E731
R = lambda reason: {"refused": reason}  # noqa: E731
ABSENT = {"absent": True}

# (type, value, expected, why)
CASES = [
    ("text", "  keep my spaces ", T("  keep my spaces "), "text is rendered as given, spaces and all"),
    ("text", "", ABSENT, "an empty value is not given"),
    ("text", "   ", ABSENT, "only spaces is not given, whatever the type"),
    ("long_text", "line one\nline two", T("line one\nline two"), "long text keeps its line breaks"),
    ("number", "150 ", T("150"), "spaces around a number go"),
    ("number", "+150", T("150"), "a leading plus goes"),
    ("number", "007", T("7"), "leading zeros go"),
    ("number", "1,500.50", T("1500.5"), "thousands commas and trailing fraction zeros go"),
    ("number", "-0.0", T("0"), "negative zero is 0"),
    ("number", ".5", T("0.5"), "a bare fraction gains its 0"),
    ("number", "2.", T("2"), "a trailing point goes"),
    ("number", "1e3", T("1000"), "an exponent is written out"),
    ("number", "1.5E-3", T("0.0015"), "a negative exponent is written out"),
    ("number", "12345678901234567890.25", T("12345678901234567890.25"), "every digit is kept; no float rounding"),
    ("number", "-42.10", T("-42.1"), "a negative number keeps its sign"),
    ("number", "1,50", R("number"), "a comma that is not a thousands separator is refused"),
    ("number", "12 apples", R("number"), "words are refused"),
    ("number", "0x1A", R("number"), "hex is refused"),
    ("number", "NaN", R("number"), "NaN is not a number here"),
    ("number", "Infinity", R("number"), "nor is Infinity"),
    ("number", "1e400", R("number"), "an exponent past 308 is refused"),
    ("number", ".", R("number"), "a lone point is refused"),
    ("integer", " 150 ", T("150"), "an integer reads like a number"),
    ("integer", "150.0", T("150"), "a zero fraction is still a whole number"),
    ("integer", "1.5e1", T("15"), "an exponent that lands on a whole number reads"),
    ("integer", "2,000", T("2000"), "thousands commas go"),
    ("integer", "-3", T("-3"), "negative whole numbers read"),
    ("integer", "150.5", R("integer"), "a fraction is refused"),
    ("integer", "ten", R("integer"), "words are refused"),
    ("boolean", "Yes", T("yes"), "yes in any case"),
    ("boolean", "TRUE", T("yes"), "true is yes"),
    ("boolean", "1", T("yes"), "1 is yes"),
    ("boolean", " no ", T("no"), "no, trimmed"),
    ("boolean", "False", T("no"), "false is no"),
    ("boolean", "0", T("no"), "0 is no"),
    ("boolean", "maybe", R("boolean"), "anything else is refused"),
    ("boolean", "y", R("boolean"), "a single letter is refused"),
    ("date", "2026-11-29", T("2026-11-29"), "the ISO form as is"),
    ("date", "2026/11/29", T("2026-11-29"), "slashes"),
    ("date", "2026.1.5", T("2026-01-05"), "dots and one-digit month and day"),
    ("date", "2026-11-29T23:30:00-05:00", T("2026-11-29"), "a date and time keeps the date as written, with no zone conversion"),
    ("date", "2026-11-29 08:00", T("2026-11-29"), "a space before the time"),
    ("date", "29/11/2026", T("2026-11-29"), "day first when the day is over 12"),
    ("date", "11/29/2026", T("2026-11-29"), "month first when the day is over 12"),
    ("date", "05.05.2026", T("2026-05-05"), "the same number both ways is not ambiguous"),
    ("date", "03/04/2026", R("date_ambiguous"), "both under 13 and different: ambiguous"),
    ("date", "29 Nov 2026", T("2026-11-29"), "day, short month, year"),
    ("date", "November 29, 2026", T("2026-11-29"), "month, day, comma, year"),
    ("date", "Sun, 29 November 2026", T("2026-11-29"), "a weekday in front"),
    ("date", "sept 3rd 2026", T("2026-09-03"), "Sept and an ordinal"),
    ("date", "2026-02-29", R("date"), "2026 is not a leap year"),
    ("date", "2024-02-29", T("2024-02-29"), "2024 is"),
    ("date", "2026-13-01", R("date"), "month 13"),
    ("date", "2026-11-29T25:00", R("date"), "a time that cannot be read takes the date with it"),
    ("date", "next tuesday", R("date"), "words that are not a date"),
    ("date", "29 Brumaire 2026", R("date"), "a month name it does not know"),
    ("date", "2026-11", R("date"), "a month without a day"),
    ("datetime", "2026-11-29T14:05:09Z", T("2026-11-29T14:05:09Z"), "the ISO form as is"),
    ("datetime", "2026-11-29 14:05", T("2026-11-29T14:05:00"), "a space and no seconds"),
    ("datetime", "2026-11-29t14:05:09.250z", T("2026-11-29T14:05:09.250Z"), "lower-case t and z, a fraction kept as written"),
    ("datetime", "2026-11-29T14:05:09+0530", T("2026-11-29T14:05:09+05:30"), "an offset gains its colon"),
    ("datetime", "2026-11-29T14:05-08", T("2026-11-29T14:05:00-08:00"), "an hour-only offset"),
    ("datetime", "2026-11-29", T("2026-11-29T00:00:00"), "a date alone is its midnight, no zone"),
    ("datetime", "29 Nov 2026", T("2026-11-29T00:00:00"), "any date spelling a date reads"),
    ("datetime", "2026-11-29T24:00", R("datetime"), "hour 24"),
    ("datetime", "2026-11-29T14:60", R("datetime"), "minute 60"),
    ("datetime", "2026-11-29T14:05+25:00", R("datetime"), "an offset that cannot be"),
    ("datetime", "03/04/2026", R("date_ambiguous"), "an ambiguous date is ambiguous here too"),
    ("datetime", "tomorrow at noon", R("datetime"), "words"),
    ("email", " ada@example.com ", T("ada@example.com"), "an email address, trimmed"),
    ("email", "Ada.Lovelace+notes@mail.example.co.uk", T("Ada.Lovelace+notes@mail.example.co.uk"), "case and plus are kept"),
    ("email", "ada@example", R("email"), "a domain without a dot"),
    ("email", "ada example.com", R("email"), "no @"),
    ("email", "ada@@example.com", R("email"), "two @"),
    ("email", "Ada <ada@example.com>", R("email"), "a display name is not an address"),
    ("url", "https://example.com", T("https://example.com"), "an https link"),
    ("url", " HTTP://Example.com/a?b=1#c ", T("HTTP://Example.com/a?b=1#c"), "trimmed, otherwise as given"),
    ("url", "https://user@example.com/path", T("https://user@example.com/path"), "a user part"),
    ("url", "example.com", R("url"), "no scheme"),
    ("url", "ftp://example.com", R("url"), "only http and https"),
    ("url", "javascript:alert(1)", R("url"), "never a script link"),
    ("url", "https://exa mple.com", R("url"), "a space inside"),
    ("url", "https://", R("url"), "no host"),
]


def main():
    out_path = sys.argv[1]
    cases = []
    for kind, value, expected, why in CASES:
        got = normalize(kind, value)
        if got != expected:
            raise SystemExit(f"{kind} {value!r}: generator says {got}, the case says {expected} ({why})")
        cases.append({"name": why, "type": kind, "value": value, "expected": expected})
    covered = {c["type"] for c in cases}
    if covered != set(TYPES):
        raise SystemExit(f"types without a case: {set(TYPES) - covered}")
    doc = {
        "$comment": "Generated by protocol/tools/gen_variable_value_vectors.py from an independent implementation of variable-values.md; every expected answer is also written by hand there.",
        "protocol": PROTOCOL,
        "types": TYPES,
        "cases": cases,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")
    print(f"{len(cases)} cases -> {out_path}")


if __name__ == "__main__":
    main()
