"""Shared metadata address rejection (Python 3.9, standard library only)."""
import ipaddress
import re


def _address_free(value):
    if not value.strip() or value != value.strip():
        return False
    # Bare integers and two/three-part numbers remain valid task ids.
    number = r"(?:0[xX][0-9A-Fa-f]+|[0-9]+)"
    if re.search(number + r"(?:\." + number + r"){3}", value):
        return False
    # Mixed dotted/hostname separators are addresses too. Keep numeric parts
    # whole, so dotted releases such as 1.2.3-rc1 remain ordinary labels.
    for match in re.finditer(r"(?<![0-9])(?=([0-9]+(?:[._-][0-9]+){3})(?![0-9]))", value):
        candidate = match.group(1)
        if ("." in candidate and ("-" in candidate or "_" in candidate)
                and all(int(part) <= 255 for part in re.split(r"[._-]", candidate))):
            return False
    if "ipv6-literal" in value.lower():
        return False
    # Whole numbers above 255 end a run, exposing adjacent address pieces.
    # Extend each piece symmetrically with glued edge digits; a whole boundary
    # token is never a glued edge. Full five-part low-number labels stay valid.
    # A left edge uses all trailing digits, even after punctuation or a space.
    parts = re.split(r"[-_]", value)
    start = 0
    while start < len(parts):
        if re.fullmatch(r"[0-9]+", parts[start]) is None or int(parts[start]) > 255:
            start += 1
            continue
        stop = start + 1
        while (stop < len(parts) and re.fullmatch(r"[0-9]+", parts[stop]) is not None
               and int(parts[stop]) <= 255):
            stop += 1
        left = (re.search(r"([0-9]+)$", parts[start - 1])
                if start and re.fullmatch(r"[0-9]+", parts[start - 1]) is None else None)
        right = (re.match(r"[0-9]+", parts[stop])
                 if stop < len(parts) and re.fullmatch(r"[0-9]+", parts[stop]) is None else None)
        extended = parts[start:stop]
        if left is not None:
            extended = [left.group(1)] + extended
        if right is not None:
            extended = extended + [right.group()]
        starts = (0, 1) if left is not None else (0,)
        ends = (len(extended), len(extended) - 1) if right is not None else (len(extended),)
        for first in starts:
            for last in ends:
                chain = extended[first:last]
                if len(chain) == 4 and all(int(part) <= 255 for part in chain):
                    return False
        start = stop
    # Glued letters cannot be distinguished from ordinary hyphenated words;
    # e.g. gaa-bb-cc-dd-ee-ff stays allowed, as does release-1-2-3-4-5.
    if re.search(r"(?<![A-Za-z0-9])(?:[0-9A-Fa-f]{1,2}-){5}[0-9A-Fa-f]{1,2}(?![A-Za-z0-9])", value):
        return False
    # Every run is scanned, even glued to letters; a following %zone is
    # outside the run. Windows include empty tokens so :: is preserved.
    checked = set()
    for match in re.finditer(r"[0-9A-Fa-f:.]+", value):
        pieces = re.split(r"([.:])", match.group())
        tokens, separators = pieces[::2], pieces[1::2]
        # Count nonempty groups once: dense punctuation must not repeatedly
        # rescan the same empty tokens in every bounded window.
        counts = [0]
        for token in tokens:
            counts.append(counts[-1] + bool(token))
        for start in range(len(tokens)):
            for stop in range(start + 2, min(len(tokens), start + 10) + 1):
                groups = counts[stop] - counts[start]
                if not 1 <= groups <= 8:
                    continue  # Only bare :: has no hex digits and remains allowed.
                middle = tokens[start + 1:stop - 1]
                joins = separators[start:stop - 1]
                first, last = tokens[start], tokens[stop - 1]
                # For MACs the existence of any endpoint cut is decided by
                # lengths: choose 2 hex digits for colon, 4 for Cisco dots.
                if (stop - start == 6 and all(join == ":" for join in joins)
                        and first and last and all(1 <= len(token) <= 2 for token in middle)):
                    return False
                if (stop - start == 3 and joins == [".", "."]
                        and len(first) >= 4 and len(last) >= 4 and len(middle[0]) == 4):
                    return False
                if (any(join != ":" for join in joins)
                        or any(len(token) > 4 for token in middle)):
                    continue
                # Any 1..4 digit cut has the same IPv6 group validity. Thus
                # the longest allowed cuts represent every endpoint variant.
                candidate = ":".join([first[-4:]] + middle + [last[:4]])
                if candidate in checked:
                    continue
                checked.add(candidate)
                if (":::" in candidate or candidate.count("::") > 1
                        or ("::" not in candidate and groups != 8)
                        or ("::" in candidate and groups == 8)):
                    continue
                try:
                    ipaddress.IPv6Address(candidate)
                except ValueError:
                    pass
                else:
                    return False
    return True

