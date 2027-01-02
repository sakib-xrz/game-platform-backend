CREATE TABLE "game_bot_names" (
  "slot" INTEGER NOT NULL CHECK ("slot" BETWEEN 1 AND 500),
  "name" VARCHAR(64) NOT NULL CHECK (length(btrim("name")) > 0),
  "imported_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "game_bot_names_pkey" PRIMARY KEY ("slot")
);
CREATE UNIQUE INDEX "game_bot_names_name_key" ON "game_bot_names"("name");
