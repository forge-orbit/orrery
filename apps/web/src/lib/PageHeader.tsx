import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { ReactNode } from "react";
import { Fragment } from "react";

export interface PageHeaderProps {
  breadcrumbs?: ReactNode[];
  title: ReactNode;
  badge?: ReactNode;
  statusToken?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** Keep compact icon-only actions pinned top-right beside the title on narrow viewports. */
  hasCompactActions?: boolean;
  /** Draw a bottom divider beneath the header. Defaults to false; tabbed views render TabList hasDivider. */
  hasDivider?: boolean;
}

export function PageHeader({
  breadcrumbs,
  title,
  badge,
  statusToken,
  subtitle,
  actions,
  hasCompactActions = false,
  hasDivider = false,
}: PageHeaderProps) {
  const titleBlock = (
    <Stack gap={0.5} data-page-title="">
      <Stack direction="horizontal" gap={2} align="center" wrap="wrap">
        <Heading level={1} color="inherit">
          {title}
        </Heading>
        {badge !== undefined &&
          (typeof badge === "string" || typeof badge === "number" ? (
            <Token label={String(badge)} color="gray" size="sm" />
          ) : (
            <Text as="span" type="code" color="secondary">
              {badge}
            </Text>
          ))}
        {statusToken}
      </Stack>
      {subtitle !== undefined && (
        <Text
          as={typeof subtitle === "string" ? "p" : "div"}
          display="block"
          type="supporting"
          color="secondary"
        >
          {subtitle}
        </Text>
      )}
    </Stack>
  );
  const hasBreadcrumbs = breadcrumbs !== undefined && breadcrumbs.length > 0;
  const actionsInBreadcrumbRow = hasCompactActions && hasBreadcrumbs;
  const actionsBlock = actions !== undefined && (
    <Stack
      direction="horizontal"
      gap={hasCompactActions ? 3 : 2}
      align="center"
      wrap={hasCompactActions ? "nowrap" : "wrap"}
      data-page-actions=""
      data-compact-actions={hasCompactActions ? "" : undefined}
    >
      {actions}
    </Stack>
  );

  return (
    <Stack as="header" gap={hasCompactActions ? 1.5 : 2} data-page-header="">
      {hasBreadcrumbs && (
        <Stack
          direction="horizontal"
          gap={2}
          align="center"
          justify="between"
          wrap={actionsInBreadcrumbRow ? "nowrap" : "wrap"}
          data-page-breadcrumb-row={actionsInBreadcrumbRow ? "compact" : undefined}
        >
          <Stack
            as="nav"
            direction="horizontal"
            gap={1.5}
            align="center"
            wrap={actionsInBreadcrumbRow ? "nowrap" : "wrap"}
            aria-label="Breadcrumb"
            data-page-breadcrumbs=""
          >
            {breadcrumbs.map((crumb, index) => (
              // oxlint-disable-next-line react/no-array-index-key -- static ordered breadcrumb segments
              <Fragment key={index}>
                {index > 0 && <Icon icon="chevronRight" size="xsm" color="secondary" />}
                {actionsInBreadcrumbRow ? (
                  <Stack
                    as="span"
                    data-breadcrumb-segment={index === breadcrumbs.length - 1 ? "last" : "ancestor"}
                  >
                    {crumb}
                  </Stack>
                ) : (
                  crumb
                )}
              </Fragment>
            ))}
          </Stack>
          {actionsInBreadcrumbRow && actionsBlock}
        </Stack>
      )}
      {actionsInBreadcrumbRow ? (
        titleBlock
      ) : (
        <Stack
          direction="horizontal"
          align="start"
          gap={3}
          wrap={hasCompactActions ? "nowrap" : "wrap"}
          data-page-header-row={hasCompactActions ? "compact" : undefined}
        >
          {titleBlock}
          {actionsBlock}
        </Stack>
      )}
      {hasDivider && <Divider />}
    </Stack>
  );
}
