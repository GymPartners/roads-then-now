#!/usr/bin/env python3
"""Checks for the version shape rule. Run: docker compose --profile pipeline run --rm -T tools python3 /tests/test_versions.py"""
import importlib.util

spec = importlib.util.spec_from_file_location("versions", "/scripts/05_versions.py")
v = importlib.util.module_from_spec(spec)
spec.loader.exec_module(v)

d = 1 / 111320  # about 1 m in degrees of latitude at the equator; fine for these checks
line = [(-1.5, 54.0), (-1.5, 54.0 + 500 * d)]
with_node = [(-1.5, 54.0), (-1.5, 54.0 + 250 * d), (-1.5, 54.0 + 500 * d)]
nudged = [(-1.5, 54.0), (-1.5 + 2 * d / 0.59, 54.0 + 250 * d), (-1.5, 54.0 + 500 * d)]
moved = [(-1.5 + 20 * d / 0.59, 54.0), (-1.5 + 20 * d / 0.59, 54.0 + 500 * d)]
longer = [(-1.5, 54.0), (-1.5, 54.0 + 600 * d)]

P = v.pack
line, with_node, nudged, moved, longer = map(P, (line, with_node, nudged, moved, longer))
assert v.same_shape(line, line), "identical"
assert v.same_shape(line, with_node), "added node on the line"
assert v.same_shape(line, nudged), "2 m wiggle"
assert not v.same_shape(line, moved), "moved 20 m"
assert not v.same_shape(line, longer), "extended 100 m"
import numpy as np
pts = [(-1.2345678, 54.1234567), (-1.2, 54.2)]
assert np.allclose(v.unpack(P(pts)), pts, atol=1e-7), "pack round trip"
print("test_versions: all passed")
