"""Named hardware projects and immutable version identities."""

from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import ForeignKey, String, UniqueConstraint, select
from sqlalchemy.orm import Mapped, mapped_column

from .core import DB, Base, IdemKey, mutate, require_row, utcnow

router = APIRouter(prefix="/api", tags=["projects"])
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class Project(Base):
    __tablename__ = "projects"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    description: Mapped[str] = mapped_column(String(1000), default="")
    eda_project: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


class ProjectVersion(Base):
    __tablename__ = "project_versions"
    __table_args__ = (UniqueConstraint("project_id", "code"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    project_id: Mapped[int] = mapped_column(ForeignKey("projects.id"), index=True)
    code: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(String(1000), default="")
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


class ProjectInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Name
    description: str = Field(default="", max_length=1000)
    eda_project: str | None = Field(default=None, max_length=255)


class VersionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: Name
    description: str = Field(default="", max_length=1000)


class ProjectUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Name | None = None
    description: str | None = Field(default=None, max_length=1000)
    eda_project: str | None = Field(default=None, max_length=255)


class ProjectView(ProjectInput):
    model_config = ConfigDict(from_attributes=True)
    id: int
    created_at: datetime


class VersionView(VersionInput):
    model_config = ConfigDict(from_attributes=True)
    id: int
    project_id: int
    created_at: datetime


@router.get("/projects", response_model=list[ProjectView])
@router.get("/eda/projects", response_model=list[ProjectView])
def projects(db: DB, eda_project: str | None = None):
    query = select(Project).order_by(Project.id)
    if eda_project is not None:
        query = query.where(Project.eda_project == eda_project)
    return db.scalars(query).all()


@router.get("/projects/{project_id}", response_model=ProjectView)
def get_project(project_id: int, db: DB):
    return require_row(db, Project, project_id)


@router.post("/projects", response_model=ProjectView, status_code=201)
def create_project(data: ProjectInput, db: DB, key: IdemKey):
    def create():
        project = Project(**data.model_dump())
        db.add(project)
        db.flush()
        return ProjectView.model_validate(project).model_dump(mode="json")

    return mutate(db, key, "project.create", data, create)


@router.patch("/projects/{project_id}", response_model=ProjectView)
def update_project(project_id: int, data: ProjectUpdate, db: DB, key: IdemKey):
    changes = data.model_dump(exclude_unset=True)
    if not changes or any(changes[k] is None for k in ("name", "description") if k in changes):
        raise HTTPException(422, "Supply valid project fields")

    def update():
        project = require_row(db, Project, project_id, lock=True)
        for field, value in changes.items():
            setattr(project, field, value)
        db.flush()
        return ProjectView.model_validate(project).model_dump(mode="json")

    return mutate(db, key, f"project.{project_id}.update", changes, update)


@router.get("/projects/{project_id}/versions", response_model=list[VersionView])
@router.get("/eda/projects/{project_id}/versions", response_model=list[VersionView])
def versions(project_id: int, db: DB):
    require_row(db, Project, project_id)
    return db.scalars(
        select(ProjectVersion).where(ProjectVersion.project_id == project_id).order_by(ProjectVersion.id)
    ).all()


@router.post("/projects/{project_id}/versions", response_model=VersionView, status_code=201)
def create_version(project_id: int, data: VersionInput, db: DB, key: IdemKey):
    def create():
        require_row(db, Project, project_id)
        version = ProjectVersion(project_id=project_id, **data.model_dump())
        db.add(version)
        db.flush()
        return VersionView.model_validate(version).model_dump(mode="json")

    return mutate(db, key, f"project.{project_id}.version.create", data, create)


@router.get("/projects/{project_id}/versions/{version_id}", response_model=VersionView)
def get_version(project_id: int, version_id: int, db: DB):
    version = require_row(db, ProjectVersion, version_id)
    if version.project_id != project_id:
        raise HTTPException(404, "Version not in this project")
    return version
