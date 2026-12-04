"""``python -m pleed``: the same command line as the ``pleed`` script."""

from pleed.cli import app

if __name__ == "__main__":
    app(prog_name="pleed")
