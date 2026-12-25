import { Effect } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { runSql } from "../database/effect-sql";
import { deleteS3Object } from "./s3";

const ASSET_URL_PATTERN = /\/api\/asset\/([a-z0-9]+)/gi;

export function extractAssetIds(
  content: string | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!content) return ids;

  ASSET_URL_PATTERN.lastIndex = 0;
  for (
    let match = ASSET_URL_PATTERN.exec(content);
    match !== null;
    match = ASSET_URL_PATTERN.exec(content)
  ) {
    if (match[1]) ids.add(match[1]);
  }

  return ids;
}

export function contentReferencesAsset(
  content: string | null | undefined,
  assetId: string,
): boolean {
  return extractAssetIds(content).has(assetId);
}

export interface AssetCleanupScope {
  taskId: string;
}

/**
 * Check whether an asset ID is still referenced in any content belonging to
 * the same task (description, comments, or activity comments).
 */
async function isAssetReferencedElsewhere(
  assetId: string,
  taskId: string,
): Promise<boolean> {
  const pattern = `%/api/asset/${assetId}%`;

  const [taskRef] = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ description: string | null }>`SELECT description FROM task
        WHERE id = ${taskId} AND description LIKE ${pattern} LIMIT 1`,
    ),
  );

  if (contentReferencesAsset(taskRef?.description, assetId)) return true;

  const commentRefs = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ content: string }>`SELECT content FROM comment
        WHERE task_id = ${taskId} AND content LIKE ${pattern}`,
    ),
  );

  if (commentRefs.some((ref) => contentReferencesAsset(ref.content, assetId))) {
    return true;
  }

  const activityRefs = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ content: string | null }>`SELECT content FROM activity
        WHERE task_id = ${taskId} AND content LIKE ${pattern}`,
    ),
  );

  if (
    activityRefs.some((ref) => contentReferencesAsset(ref.content, assetId))
  ) {
    return true;
  }

  return false;
}

export async function deleteOrphanedAssets(
  oldContent: string | null | undefined,
  newContent: string | null | undefined,
  scope: AssetCleanupScope,
): Promise<void> {
  const oldIds = extractAssetIds(oldContent);
  const newIds = extractAssetIds(newContent);

  const removedIds = [...oldIds].filter((id) => !newIds.has(id));
  if (removedIds.length === 0) return;

  const assets = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ id: string; objectKey: string }>`
        SELECT id, object_key AS "objectKey" FROM asset
        WHERE id IN ${sql.in(removedIds)} AND task_id = ${scope.taskId}`,
    ),
  );

  const assetsToDelete: Array<(typeof assets)[number]> = [];
  for (const asset of assets) {
    const stillReferenced = await isAssetReferencedElsewhere(
      asset.id,
      scope.taskId,
    );
    if (!stillReferenced) {
      assetsToDelete.push(asset);
    }
  }

  if (assetsToDelete.length === 0) return;

  const deleteResults = await deleteS3Keys(
    assetsToDelete.map((asset) => asset.objectKey),
  );

  const deletedAssetIds = assetsToDelete
    .filter((_, index) => deleteResults[index]?.status === "fulfilled")
    .map((asset) => asset.id);

  if (deletedAssetIds.length === 0) return;

  await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql`DELETE FROM asset WHERE id IN ${sql.in(deletedAssetIds)}`,
    ),
  );
}

export async function getTaskAssetKeys(taskId: string): Promise<string[]> {
  const assets = await runSql(
    Effect.flatMap(
      SqlClient,
      (sql) => sql<{ objectKey: string }>`SELECT object_key AS "objectKey"
        FROM asset WHERE task_id = ${taskId}`,
    ),
  );

  return assets.map((a) => a.objectKey);
}

export async function deleteS3Keys(
  keys: string[],
): Promise<PromiseSettledResult<void>[]> {
  const deleteResults = await Promise.allSettled(
    keys.map((key) => deleteS3Object(key)),
  );

  const failedDeletions = keys
    .map((key, index) => ({ key, result: deleteResults[index] }))
    .filter(
      (
        deletion,
      ): deletion is {
        key: string;
        result: PromiseRejectedResult;
      } => deletion.result?.status === "rejected",
    );

  if (failedDeletions.length > 0) {
    console.error(
      "Failed to delete S3 objects",
      failedDeletions.map(({ key, result }) => ({
        key,
        reason: result.reason,
      })),
    );
  }

  return deleteResults;
}
