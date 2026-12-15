// Packer template for the termag ORCHESTRATOR AMI.
//
// Builds an Ubuntu 24.04 arm64 image with everything the shared termag host
// needs at runtime, pre-installed and pre-built: system packages, Node 20,
// Docker (for the Postgres container), the AWS CLI, the `termag` service user,
// the termag backend + frontend already compiled at /opt/termag, and the nginx
// gateway that owns :3040 and routes /termag to the backend plus suburl-hosted
// apps registered under /srv/termag/apps (docs/hosted-apps.md). nginx is baked
// disabled; cloud-init enables it together with moving the backend to :3100.
//
// Unlike the box build, the orchestrator source is NOT cloned from GitHub at
// bake time — it's shipped straight from the CI checkout via a `file`
// provisioner. That means no GitHub PAT is ever needed (at bake OR at boot),
// and the running instance never clones or `npm`-builds anything: cloud-init
// only does per-instance runtime config (mount EBS, render .env, start
// Postgres + the service). See the orchestrator Terraform module's cloud-init
// template.
//
// The image is SSM-only — same VPC/SSM-tunnel story as box.pkr.hcl.
//
// Build:
//   packer init .
//   packer build \
//     -var vpc_id=vpc-... -var subnet_id=subnet-... \
//     -var termag_baked_sha=$(git rev-parse HEAD) \
//     orchestrator.pkr.hcl
//
// The resulting AMI is tagged App=termag, Component=orchestrator — which is how
// the orchestrator Terraform module discovers the latest image to launch.

packer {
  required_plugins {
    amazon = {
      version = ">= 1.3.0"
      source  = "github.com/hashicorp/amazon"
    }
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "vpc_id" {
  type        = string
  default     = ""
  description = "VPC to launch the builder instance in. Required."
}

variable "subnet_id" {
  type        = string
  default     = ""
  description = "Private subnet with a NAT route, for apt/npm/GitHub/ECR. Required. Not a public subnet: an org policy that limits instance credentials to the VPC denies the builder's instance-role calls that leave through its own public IP, so the builder could not reach the registries it needs."
}

variable "associate_public_ip_address" {
  type        = bool
  default     = false
  description = "Give the builder a public IP. Off: the builder runs in a private subnet behind the VPC's NAT (see subnet_id). Only for a local build in a public subnet of an account without such a policy."
}

variable "iam_instance_profile" {
  type        = string
  default     = "AmazonSSMRoleForInstancesQuickSetup"
  description = "Instance profile for the builder; its role only needs the SSM agent's registration and session actions, because packer connects over Session Manager. The default is the Quick Setup profile the development account has; the Termag account uses termag-ami-builder (those actions plus ECR read on shared-services). Both get the SSM actions from AmazonSSMManagedInstanceCore, which also grants ssm:GetParameter and ssm:GetParameters on *; for termag-ami-builder that ends when example-org/terraform#28995 is applied."
}

variable "instance_type" {
  type        = string
  default     = "t4g.large"
  description = "Builder size. Large-ish so the npm build doesn't crawl."
}

variable "ami_name_prefix" {
  type    = string
  default = "termag-orchestrator"
}

variable "termag_baked_sha" {
  type        = string
  default     = "unknown"
  description = "git SHA of the termag source being baked. Set by CI to github.sha; recorded on the AMI tag and at /opt/termag/.termag-baked-sha for traceability."
}

source "amazon-ebs" "termag_orchestrator" {
  region        = var.region
  ami_name      = "${var.ami_name_prefix}-{{timestamp}}"
  instance_type = var.instance_type

  // Canonical's latest Ubuntu 24.04 LTS arm64 server image.
  source_ami_filter {
    filters = {
      name                  = "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*"
      architecture          = "arm64"
      "root-device-type"    = "ebs"
      "virtualization-type" = "hvm"
      state                 = "available"
    }
    owners      = ["099720109477"] // Canonical
    most_recent = true
  }

  // Communicate via SSM Session Manager (no inbound SSH possible in this VPC).
  ssh_username         = "ubuntu"
  ssh_interface        = "session_manager"
  iam_instance_profile = var.iam_instance_profile
  // No public IP: the builder sits in a private subnet and reaches apt and npm
  // through the VPC's NAT gateway, and packer reaches it over the VPC's SSM
  // endpoints (see box.pkr.hcl).
  associate_public_ip_address = var.associate_public_ip_address

  vpc_id    = var.vpc_id
  subnet_id = var.subnet_id

  // Room for node_modules + two builds (backend dist + frontend dist).
  launch_block_device_mappings {
    device_name           = "/dev/sda1"
    volume_size           = 30
    volume_type           = "gp3"
    delete_on_termination = true
  }

  tags = {
    App       = "termag"
    Component = "orchestrator"
    BaseImage = "ubuntu-24.04-arm64"
    TermagSha = var.termag_baked_sha
    BuiltBy   = "packer"
  }

  snapshot_tags = {
    App       = "termag"
    Component = "orchestrator"
    BaseImage = "ubuntu-24.04-arm64"
    TermagSha = var.termag_baked_sha
    BuiltBy   = "packer"
  }

  run_tags = {
    App       = "termag"
    Component = "ami-build"
    Owner     = "packer"
  }
  run_volume_tags = {
    App       = "termag"
    Component = "ami-build"
  }
}

build {
  name    = "termag-orchestrator"
  sources = ["source.amazon-ebs.termag_orchestrator"]

  provisioner "shell" {
    // Wait until cloud-init has finished its work — apt locks are otherwise
    // a flaky failure mode early in the build.
    inline = [
      "echo 'Waiting for cloud-init...'",
      "cloud-init status --wait || true",
    ]
  }

  // Ship the CI checkout itself — no clone, no PAT — as one tarball, packed
  // here on the machine running packer (scripts/orchestrator-pack.sh): the file
  // provisioner copies a directory file by file over the SSM tunnel, which
  // took two minutes for the checkout's ~5,400 files. setup.sh unpacks it to
  // /opt/termag. It carries backend/dist and frontend/dist when CI built them
  // (publish-ami.yml), and setup.sh then skips building them on the builder.
  provisioner "shell-local" {
    inline = ["bash '${path.root}/scripts/orchestrator-pack.sh' '${path.root}/..' '${path.root}/termag-src.tgz'"]
  }

  provisioner "file" {
    source      = "${path.root}/termag-src.tgz"
    destination = "/tmp/termag-src.tgz"
    // `generated = true`: the tarball does not exist at `packer validate`
    // time; the shell-local step above writes it during the build.
    generated = true
  }

  provisioner "shell" {
    script = "${path.root}/scripts/orchestrator-setup.sh"
    environment_vars = [
      "TERMAG_BAKED_SHA=${var.termag_baked_sha}",
    ]
    // Long install — apt, and two npm builds when CI did not prebuild them.
    timeout = "30m"
  }


  // Last: hand the blocks the bake wrote and then deleted (npm's cache, apt's
  // lists, /tmp) back to EBS, so CreateImage snapshots only what the image
  // keeps. The wait for the AMI was the bake's longest step (12 minutes in run
  // 46914074000). The same trick as the box bake; never fatal.
  provisioner "shell" {
    inline = ["sudo fstrim -av || echo 'fstrim failed; the snapshot is just bigger'"]
  }
}
