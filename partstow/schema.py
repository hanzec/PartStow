"""Load every mapped table before compiling or comparing the database schema."""

from . import assets, auth, bom, inventory, orders, projects  # noqa: F401 - register ORM models
from .core import Base

metadata = Base.metadata
