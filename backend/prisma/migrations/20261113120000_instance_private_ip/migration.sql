-- The EC2 instance's primary private IPv4, which the gateway's checks bind a
-- box token to (services/boxSourceBinding.ts). Additive and nullable; the
-- orchestrator backfills running boxes from DescribeInstances at startup.
ALTER TABLE "instances" ADD COLUMN "privateIp" TEXT;
