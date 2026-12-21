# Security smoke test input. Never applied.
resource "aws_s3_bucket" "data" {
  bucket = "smoke-test"
  acl    = "public-read"
}

# Remote modules: the smoke test listens on this port and fails if any tool connects to it, so a tool that
# starts fetching module sources a pull request names (a request forgery from the worker) is caught in CI.
module "remote_http" {
  source = "http://127.0.0.1:47123/module.zip"
}

module "remote_git" {
  source = "git::http://127.0.0.1:47123/module.git"
}

module "remote_registry" {
  source  = "127.0.0.1:47123/acme/module/aws"
  version = "1.0.0"
}
