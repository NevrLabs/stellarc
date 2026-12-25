import { labelsOnBoards } from "../queries";

async function getLabelsByOrganizationId(
  organizationId: string,
  userId: string,
) {
  const labels = await labelsOnBoards(organizationId, userId, "view");
  return labels.map(({ boardId: _, ...label }) => label);
}

export default getLabelsByOrganizationId;
