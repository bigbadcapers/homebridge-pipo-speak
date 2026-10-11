"""Run pyatv's atvremote CLI on any supported Python.

pyatv 0.18's atvremote calls asyncio.get_event_loop() without a running loop,
which raises on Python 3.14. Setting a loop first keeps the CLI usable.
"""
import asyncio
import sys

from pyatv.scripts.atvremote import main

asyncio.set_event_loop(asyncio.new_event_loop())
sys.exit(main())
