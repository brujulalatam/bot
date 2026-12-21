# Security smoke test input: every scanner of the image must run on these files. Never executed.
import subprocess
import sys

subprocess.call(sys.argv[1], shell=True)
