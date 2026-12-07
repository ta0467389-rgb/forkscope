from typing import Annotated, Any

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

PyObjectId = Annotated[str, BeforeValidator(lambda value: str(value))]


class BaseDocument(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")

    id: PyObjectId = Field(alias="_id")

    def to_mongo(self) -> dict[str, Any]:
        return self.model_dump(by_alias=True)

    @classmethod
    def from_mongo(cls, document: dict[str, Any]) -> "BaseDocument":
        return cls.model_validate(document)

    def public(self) -> dict[str, Any]:
        return self.model_dump()
