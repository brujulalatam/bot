import tarfile
import random
import jwt
from flask import Flask, request, redirect

app = Flask(__name__)


def queries(cursor, user_id, name):
    # ruleid: lyzard.py.sql-built-from-strings
    cursor.execute("SELECT * FROM users WHERE id = %s" % user_id)
    # ruleid: lyzard.py.sql-built-from-strings
    cursor.execute(f"DELETE FROM users WHERE name = '{name}'")
    # ok: lyzard.py.sql-built-from-strings
    cursor.execute("SELECT * FROM users WHERE id = %s", (user_id,))


@app.route("/go")
def go():
    # ruleid: lyzard.py.request-data-to-dangerous-sink
    return redirect(request.args.get("next"))


def unpack(path):
    with tarfile.open(path) as archive:
        # ruleid: lyzard.py.archive-extraction-without-filter
        archive.extractall("/tmp/out")
    with tarfile.open(path) as safe:
        # ok: lyzard.py.archive-extraction-without-filter
        safe.extractall("/tmp/out", filter="data")


def tokens(token):
    # ruleid: lyzard.py.jwt-signature-not-verified
    jwt.decode(token, options={"verify_signature": False})
    # ok: lyzard.py.jwt-signature-not-verified
    jwt.decode(token, "key", algorithms=["HS256"])
    # ruleid: lyzard.py.insecure-randomness-for-secrets
    reset_token = str(random.randint(0, 999999))
    return reset_token


# ruleid: lyzard.py.debug-mode-enabled
app.run(debug=True)
