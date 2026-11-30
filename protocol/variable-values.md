# Variable values · protocol 4.5.0

A slot variable may carry a `type` and `choices` (`schemas/manifest.schema.json` › `$defs/variable`, capability `variable_details`). These govern **how a value is asked for and checked**. They do not change what is sent: every value is rendered into the prompt as text.

`vectors/variable-values.json` is the test. The TypeScript Steps core (`normalizeVariableValue`, which Zapier and n8n use) and the AirPrompter service's run-start check run every case and must agree.

## Types

A missing `type` means `text`.

| `type` | Reads | Rendered as | Zapier field | n8n field | JSON Schema |
|---|---|---|---|---|---|
| `text` | anything | as given | `string` | `string` | `string` |
| `long_text` | anything | as given | `text` | `string` | `string` |
| `number` | a decimal number | its exact decimal text | `number` | `number` | `number` |
| `integer` | a number with no fraction | its exact decimal text | `integer` | `number` + this check | `integer` |
| `boolean` | yes/true/1, no/false/0 | `yes` / `no` | `boolean` | `boolean` | `boolean` |
| `date` | a date in one of the spellings below | `YYYY-MM-DD` | `datetime` | `dateTime` | `string`, `format: date` |
| `datetime` | an ISO 8601 date and time, or a date | ISO 8601 | `datetime` | `dateTime` | `string`, `format: date-time` |
| `email` | one address, `local@domain.tld` | trimmed | `string` + this check | `string` + this check | `string`, `format: email` |
| `url` | an `http` or `https` link with a host | trimmed | `string` + this check | `url` | `string`, `format: uri` |

## Rules

A value that reads is normalised and never refused. A value that cannot be read fails the step before rendering, with a plain message that names the variable and the type. The message never repeats the value, because it may be an end user's text.

- **Not given.** An empty value, or one of only spaces, is not given, whatever the type. An optional variable's `default` then applies, and a required one is missing.
- **Text and long text** are rendered exactly as given, spaces included.
- **Every other type** is trimmed first.
- **Number.**
  - Accepted: an optional sign, digits with an optional fraction, and an optional exponent. Thousands commas count only in groups of three (`1,500.50`).
  - Normalised as text, never through a float, so every digit is kept. The `+`, leading zeros and trailing fraction zeros are dropped, an exponent is written out, and `-0` becomes `0`.
  - Refused: an exponent past ±308, hex, `NaN`, `Infinity` and words.
- **Integer.** A number whose normalised text has no fraction, so `150.0` and `1.5e1` read.
- **Boolean.** `yes`, `true` or `1` become `yes`. `no`, `false` or `0` become `no`. Case doesn't matter. Nothing else reads.
- **Date** accepts:
  - `YYYY-MM-DD`, with `/` or `.` also allowed and one-digit months and days.
  - An ISO date and time. Its date is kept as written, with no time-zone conversion.
  - English month names: full, three letters, or `Sept`. Ordinals and a leading weekday are fine, as in `29 Nov 2026`, `November 29, 2026` or `Sun, 29 November 2026`.
  - `D/M/YYYY` or `M/D/YYYY` (also with `.` or `-`), but only when the order is clear: one part is over 12, or both are the same.
  - When both parts are 12 or under and differ, it is `date_ambiguous`: ask for `YYYY-MM-DD`.
  - The date must exist on the calendar, and leap years count.
- **Date and time.**
  - `YYYY-MM-DD`, then `T`, `t` or a space, then `HH:MM`, optional `:SS` and fraction, and an optional zone: `Z`/`z`, `±HH:MM`, `±HHMM` or `±HH`.
  - Written as `YYYY-MM-DDTHH:MM:SS[fraction][Z|±HH:MM]`, with the fraction kept as given.
  - A date alone, in any date spelling, becomes its midnight with no zone.
- **Email.** One `@`, no spaces, and a domain with a dot. A display name (`Ada <ada@example.com>`) is not an address.
- **Link.** The scheme is `http` or `https` (any case), followed by `://` and a host, with no spaces. Nothing else is changed.
- **Choices** are the values the asking UI offers, in the author's order. A runtime does not refuse a value outside them; the service checks that each choice fits the type when it is saved.
- **Arms that disagree.** A step checks a value before the A/B arm is picked. When the slot's arms declare a variable differently, the base pin's type and choices are used, as for its default.

A `default` is not checked at render: the service normalised it when the version was saved, and the signature covers it.
