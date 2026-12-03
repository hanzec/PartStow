"""initial inventory and project schema

Revision ID: 0001
Revises:
Create Date: 2026-12-02 15:52:32.668479

"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = "0001"
down_revision: str | Sequence[str] | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    op.create_table(
        "commands",
        sa.Column("key_hash", sa.String(length=64), nullable=False),
        sa.Column("fingerprint", sa.String(length=64), nullable=False),
        sa.Column("result", sa.JSON(), nullable=False),
        sa.PrimaryKeyConstraint("key_hash", name=op.f("pk_commands")),
    )
    op.create_table(
        "order_imports",
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("order_ids", sa.JSON(), nullable=False),
        sa.Column("row_count", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("digest", name=op.f("pk_order_imports")),
    )
    op.create_table(
        "parts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("sku", sa.String(length=40), nullable=False),
        sa.Column("name", sa.String(length=180), nullable=False),
        sa.Column("model", sa.String(length=180), nullable=False),
        sa.Column("package", sa.String(length=120), nullable=False),
        sa.Column("location", sa.String(length=180), nullable=False),
        sa.Column("quantity", sa.BigInteger(), nullable=False),
        sa.Column("reserved", sa.BigInteger(), nullable=False),
        sa.Column("amount_micro", sa.BigInteger(), nullable=False),
        sa.Column("latest_price_micro", sa.BigInteger(), nullable=True),
        sa.CheckConstraint("amount_micro >= 0 AND (quantity > 0 OR amount_micro = 0)", name="ck_part_amount"),
        sa.CheckConstraint(
            "quantity >= 0 AND reserved >= 0 AND reserved <= quantity", name="ck_part_quantity"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_parts")),
        sa.UniqueConstraint("sku", name=op.f("uq_parts_sku")),
    )
    op.create_table(
        "plugin_tokens",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=100), nullable=False),
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("owner", sa.String(length=255), nullable=False),
        sa.Column("realm", sa.String(length=64), nullable=False),
        sa.Column("scopes", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_plugin_tokens")),
        sa.UniqueConstraint("digest", name=op.f("uq_plugin_tokens_digest")),
    )
    op.create_table(
        "projects",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.Column("description", sa.String(length=1000), nullable=False),
        sa.Column("eda_project", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_projects")),
        sa.UniqueConstraint("name", name=op.f("uq_projects_name")),
    )
    op.create_table(
        "purchase_orders",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("identity", sa.String(length=64), nullable=False),
        sa.Column("number", sa.String(length=100), nullable=False),
        sa.Column("supplier", sa.String(length=120), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_purchase_orders")),
        sa.UniqueConstraint("identity", name=op.f("uq_purchase_orders_identity")),
    )
    with op.batch_alter_table("purchase_orders", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_purchase_orders_number"), ["number"], unique=False)

    op.create_table(
        "web_sessions",
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("provider", sa.String(length=64), nullable=False),
        sa.Column("subject", sa.String(length=200), nullable=False),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint("digest", name=op.f("pk_web_sessions")),
    )
    with op.batch_alter_table("web_sessions", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_web_sessions_expires_at"), ["expires_at"], unique=False)

    op.create_table(
        "project_versions",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("code", sa.String(length=120), nullable=False),
        sa.Column("description", sa.String(length=1000), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["project_id"], ["projects.id"], name=op.f("fk_project_versions_project_id_projects")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_project_versions")),
        sa.UniqueConstraint("project_id", "code", name=op.f("uq_project_versions_project_id_code")),
    )
    with op.batch_alter_table("project_versions", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_project_versions_project_id"), ["project_id"], unique=False)

    op.create_table(
        "purchase_lines",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("order_id", sa.Integer(), nullable=False),
        sa.Column("source_key", sa.String(length=128), nullable=False),
        sa.Column("sku", sa.String(length=64), nullable=False),
        sa.Column("name", sa.String(length=180), nullable=False),
        sa.Column("model", sa.String(length=180), nullable=False),
        sa.Column("package", sa.String(length=120), nullable=False),
        sa.Column("ordered", sa.Integer(), nullable=False),
        sa.Column("received", sa.Integer(), nullable=False),
        sa.Column("unit_price_micro", sa.BigInteger(), nullable=True),
        sa.Column("total_micro", sa.BigInteger(), nullable=True),
        sa.Column("received_micro", sa.BigInteger(), nullable=False),
        sa.CheckConstraint(
            "received >= 0 AND ordered > 0 AND received <= ordered", name=op.f("ck_purchase_lines_")
        ),
        sa.ForeignKeyConstraint(
            ["order_id"], ["purchase_orders.id"], name=op.f("fk_purchase_lines_order_id_purchase_orders")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_purchase_lines")),
        sa.UniqueConstraint("order_id", "source_key", name=op.f("uq_purchase_lines_order_id_source_key")),
    )
    with op.batch_alter_table("purchase_lines", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_purchase_lines_order_id"), ["order_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_purchase_lines_sku"), ["sku"], unique=False)

    op.create_table(
        "bom_snapshots",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("version_id", sa.Integer(), nullable=False),
        sa.Column("digest", sa.String(length=64), nullable=False),
        sa.Column("scope", sa.String(length=160), nullable=False),
        sa.Column("variant", sa.String(length=160), nullable=False),
        sa.Column("editor_project", sa.String(length=160), nullable=True),
        sa.Column("assembly_filtered", sa.Boolean(), nullable=False),
        sa.Column("parent_id", sa.Integer(), nullable=True),
        sa.Column("rows", sa.JSON(), nullable=False),
        sa.Column("parts", sa.JSON(), nullable=False),
        sa.Column("issues", sa.JSON(), nullable=False),
        sa.ForeignKeyConstraint(
            ["parent_id"], ["bom_snapshots.id"], name=op.f("fk_bom_snapshots_parent_id_bom_snapshots")
        ),
        sa.ForeignKeyConstraint(
            ["version_id"], ["project_versions.id"], name=op.f("fk_bom_snapshots_version_id_project_versions")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_bom_snapshots")),
        sa.UniqueConstraint("version_id", "digest", name=op.f("uq_bom_snapshots_version_id_digest")),
    )
    with op.batch_alter_table("bom_snapshots", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_bom_snapshots_version_id"), ["version_id"], unique=False)

    op.create_table(
        "project_assets",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("project_id", sa.Integer(), nullable=False),
        sa.Column("purchase_version_id", sa.Integer(), nullable=False),
        sa.Column("sku", sa.String(length=80), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("name", sa.String(length=160), nullable=False),
        sa.Column("specification", sa.String(length=500), nullable=False),
        sa.Column("location", sa.String(length=160), nullable=False),
        sa.CheckConstraint("kind IN ('pcb', 'stencil')", name="ck_asset_kind"),
        sa.ForeignKeyConstraint(
            ["project_id"], ["projects.id"], name=op.f("fk_project_assets_project_id_projects")
        ),
        sa.ForeignKeyConstraint(
            ["purchase_version_id"],
            ["project_versions.id"],
            name=op.f("fk_project_assets_purchase_version_id_project_versions"),
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_project_assets")),
        sa.UniqueConstraint("project_id", "sku", name="uq_asset_project_sku"),
    )
    with op.batch_alter_table("project_assets", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_project_assets_project_id"), ["project_id"], unique=False)
        batch_op.create_index(
            batch_op.f("ix_project_assets_purchase_version_id"), ["purchase_version_id"], unique=False
        )

    op.create_table(
        "asset_receipts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("asset_id", sa.Integer(), nullable=False),
        sa.Column("supplier", sa.String(length=160), nullable=False),
        sa.Column("order_ref", sa.String(length=160), nullable=False),
        sa.Column("received_on", sa.Date(), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("remaining", sa.Integer(), nullable=False),
        sa.Column("paid_minor", sa.BigInteger(), nullable=False),
        sa.Column("currency", sa.String(length=3), nullable=False),
        sa.Column("actor", sa.String(length=255), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("paid_minor >= 0", name="ck_asset_receipt_paid"),
        sa.CheckConstraint(
            "quantity > 0 AND remaining >= 0 AND remaining <= quantity", name="ck_asset_lot_quantity"
        ),
        sa.ForeignKeyConstraint(
            ["asset_id"], ["project_assets.id"], name=op.f("fk_asset_receipts_asset_id_project_assets")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_asset_receipts")),
    )
    with op.batch_alter_table("asset_receipts", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_asset_receipts_asset_id"), ["asset_id"], unique=False)

    op.create_table(
        "batches",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("version_id", sa.Integer(), nullable=False),
        sa.Column("snapshot_id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=160), nullable=False),
        sa.Column("sets", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=12), nullable=False),
        sa.CheckConstraint("sets > 0", name=op.f("ck_batches_")),
        sa.ForeignKeyConstraint(
            ["snapshot_id"], ["bom_snapshots.id"], name=op.f("fk_batches_snapshot_id_bom_snapshots")
        ),
        sa.ForeignKeyConstraint(
            ["version_id"], ["project_versions.id"], name=op.f("fk_batches_version_id_project_versions")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_batches")),
    )
    with op.batch_alter_table("batches", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_batches_version_id"), ["version_id"], unique=False)

    op.create_table(
        "stencil_versions",
        sa.Column("asset_id", sa.Integer(), nullable=False),
        sa.Column("version_id", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(
            ["asset_id"], ["project_assets.id"], name=op.f("fk_stencil_versions_asset_id_project_assets")
        ),
        sa.ForeignKeyConstraint(
            ["version_id"],
            ["project_versions.id"],
            name=op.f("fk_stencil_versions_version_id_project_versions"),
        ),
        sa.PrimaryKeyConstraint("asset_id", "version_id", name=op.f("pk_stencil_versions")),
    )
    op.create_table(
        "asset_movements",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("receipt_id", sa.Integer(), nullable=False),
        sa.Column("batch_id", sa.Integer(), nullable=True),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("reason", sa.String(length=255), nullable=False),
        sa.Column("actor", sa.String(length=255), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("quantity > 0", name="ck_asset_movement_quantity"),
        sa.ForeignKeyConstraint(
            ["batch_id"], ["batches.id"], name=op.f("fk_asset_movements_batch_id_batches")
        ),
        sa.ForeignKeyConstraint(
            ["receipt_id"], ["asset_receipts.id"], name=op.f("fk_asset_movements_receipt_id_asset_receipts")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_asset_movements")),
    )
    with op.batch_alter_table("asset_movements", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_asset_movements_batch_id"), ["batch_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_asset_movements_receipt_id"), ["receipt_id"], unique=False)

    op.create_table(
        "movements",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("part_id", sa.Integer(), nullable=False),
        sa.Column("batch_id", sa.Integer(), nullable=True),
        sa.Column("original_id", sa.Integer(), nullable=True),
        sa.Column("kind", sa.String(length=24), nullable=False),
        sa.Column("quantity", sa.BigInteger(), nullable=False),
        sa.Column("amount_micro", sa.BigInteger(), nullable=False),
        sa.Column("unit_price_micro", sa.BigInteger(), nullable=True),
        sa.Column("balance_quantity", sa.BigInteger(), nullable=False),
        sa.Column("balance_micro", sa.BigInteger(), nullable=False),
        sa.Column("source", sa.String(length=255), nullable=False),
        sa.Column("supplier", sa.String(length=180), nullable=False),
        sa.Column("actor", sa.String(length=255), nullable=False),
        sa.Column("occurred_on", sa.Date(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["batch_id"], ["batches.id"], name=op.f("fk_movements_batch_id_batches")),
        sa.ForeignKeyConstraint(
            ["original_id"], ["movements.id"], name=op.f("fk_movements_original_id_movements")
        ),
        sa.ForeignKeyConstraint(["part_id"], ["parts.id"], name=op.f("fk_movements_part_id_parts")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_movements")),
    )
    with op.batch_alter_table("movements", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_movements_batch_id"), ["batch_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_movements_occurred_on"), ["occurred_on"], unique=False)
        batch_op.create_index(batch_op.f("ix_movements_original_id"), ["original_id"], unique=False)
        batch_op.create_index(batch_op.f("ix_movements_part_id"), ["part_id"], unique=False)

    op.create_table(
        "reservations",
        sa.Column("batch_id", sa.Integer(), nullable=False),
        sa.Column("part_id", sa.Integer(), nullable=False),
        sa.Column("quantity", sa.BigInteger(), nullable=False),
        sa.CheckConstraint("quantity > 0", name="ck_reservation_positive"),
        sa.ForeignKeyConstraint(["batch_id"], ["batches.id"], name=op.f("fk_reservations_batch_id_batches")),
        sa.ForeignKeyConstraint(["part_id"], ["parts.id"], name=op.f("fk_reservations_part_id_parts")),
        sa.PrimaryKeyConstraint("batch_id", "part_id", name=op.f("pk_reservations")),
    )
    op.create_table(
        "purchase_receipts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("line_id", sa.Integer(), nullable=False),
        sa.Column("movement_id", sa.Integer(), nullable=False),
        sa.Column("quantity", sa.Integer(), nullable=False),
        sa.Column("amount_micro", sa.BigInteger(), nullable=False),
        sa.Column("received_on", sa.Date(), nullable=False),
        sa.ForeignKeyConstraint(
            ["line_id"], ["purchase_lines.id"], name=op.f("fk_purchase_receipts_line_id_purchase_lines")
        ),
        sa.ForeignKeyConstraint(
            ["movement_id"], ["movements.id"], name=op.f("fk_purchase_receipts_movement_id_movements")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_purchase_receipts")),
        sa.UniqueConstraint("movement_id", name=op.f("uq_purchase_receipts_movement_id")),
    )
    with op.batch_alter_table("purchase_receipts", schema=None) as batch_op:
        batch_op.create_index(batch_op.f("ix_purchase_receipts_line_id"), ["line_id"], unique=False)


def downgrade() -> None:
    """Drop child tables first; indexes are removed along with their tables."""
    op.drop_table("purchase_receipts")
    op.drop_table("reservations")
    op.drop_table("movements")
    op.drop_table("asset_movements")
    op.drop_table("stencil_versions")
    op.drop_table("batches")
    op.drop_table("asset_receipts")
    op.drop_table("project_assets")
    op.drop_table("bom_snapshots")
    op.drop_table("purchase_lines")
    op.drop_table("project_versions")
    op.drop_table("web_sessions")
    op.drop_table("purchase_orders")
    op.drop_table("projects")
    op.drop_table("plugin_tokens")
    op.drop_table("parts")
    op.drop_table("order_imports")
    op.drop_table("commands")
