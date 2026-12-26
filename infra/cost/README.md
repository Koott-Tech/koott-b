# What the AWS set-up costs

Made by `node infra/cost/table.js`: do not edit by hand. Amazon's list prices for Asia Pacific (Mumbai), read on 2026-12-24, without tax. $1 = ₹92.91 ([source](https://open.er-api.com/v6/latest/USD)).

### Staging

| Part | A month | In rupees |
|---|---|---|
| The site: 0.5 processor, 1 GB | $11 | ₹990 |
| The API: 0.5 processor, 1 GB | $11 | ₹990 |
| The jobs process: 0.25 processor, 0.5 GB | $5.30 | ₹490 |
| The database API: 0.25 processor, 0.5 GB | $5.30 | ₹490 |
| Database: t4g.micro, 20 GB | $18 | ₹1,670 |
| Load balancer, inside the network (depends on use) | $18 | ₹1,680 |
| Public addresses, for going out only: 4 (the site, the API, the jobs process, the database API) | $15 | ₹1,360 |
| Files, app images and logs (5, 3 and 1 GB) (depends on use) | $1.10 | ₹100 |
| Alarms, the key of the secrets, the database's password, names inside the network | $4.20 | ₹390 |
| **Together** | **$88** | **₹8,150** |

### Production

| Part | A month | In rupees |
|---|---|---|
| The site: 0.5 processor, 1 GB | $11 | ₹990 |
| The API: 0.5 processor, 1 GB | $11 | ₹990 |
| The jobs process: 0.25 processor, 0.5 GB | $5.30 | ₹490 |
| The database API: 0.25 processor, 0.5 GB | $5.30 | ₹490 |
| Database: t4g.small, 20 GB | $33 | ₹3,090 |
| Load balancer, inside the network (depends on use) | $20 | ₹1,890 |
| Public addresses, for going out only: 4 (the site, the API, the jobs process, the database API) | $15 | ₹1,360 |
| Files, app images and logs (10, 3 and 5 GB) (depends on use) | $3.90 | ₹360 |
| Alarms, the key of the secrets, the database's password, names inside the network | $4.20 | ₹390 |
| **Together** | **$108** | **₹10,050** |

### The weeks when the old and the new system both run

Staging and production together: **$196** a month (₹18,200). With the way back open, from the switch on: **$213** a month (₹19,800), about $107 for the 14 days after the switch. Supabase, Vercel and the old server go on costing what they cost today; their bills are not in this table. Staging can sleep when nobody tests: its four services then cost nothing.

### What each choice would add to production

| Choice | A month | What it brings |
|---|---|---|
| A standby database in the second zone | $33 (₹3,090) | When the database server fails, the second one takes over in a minute or two. Without it: some time without bookings while Amazon starts another |
| A NAT gateway instead of public addresses | $30 (₹2,780) | One layer of protection more: the servers have no public address at all. Plus $0.056 for each GB. The public addresses fall away |
| A flood limit in front of the site and the API | $15 (₹1,410) | Stops one visitor who asks for thousands of pages. Plus $0.6 for each million requests; one million is counted |
| The look at the database copy, the comparison each night and their alarms, while the copy runs | $2.82 (₹260) | Somebody is told when the copy falls behind, when the two databases are not the same or were not compared, when the old database holds too much for it, and when files wait for repair |
| The way back open: its sender and alarms, and 80 GB for the database | $17 (₹1,610) | The old system stays ready to take over again. $7.86 of it is the disk, which stays that large also afterwards |
| The way out for the database copy | nothing | Free (an outgoing gateway for IPv6). Only what the database sends is paid, a few cents |

CloudFront is free up to 1,000 GB and 10 million requests a month; above that a GB costs $0.109 in India. The free amounts of alarms and logs are not taken off. Certificates, plain settings, budgets and warnings by email are free too. One-off tasks during a release cost less than a cent.

### Prices used

| What | Price | Source |
|---|---|---|
| one processor, an hour (Fargate, ARM) | $0.02383 | [Amazon](https://aws.amazon.com/fargate/pricing/) |
| 1 GB of memory, an hour (Fargate, ARM) | $0.00261 | [Amazon](https://aws.amazon.com/fargate/pricing/) |
| database server, an hour | $0.021 | [Amazon](https://aws.amazon.com/rds/postgresql/pricing/) |
| database server, an hour | $0.042 | [Amazon](https://aws.amazon.com/rds/postgresql/pricing/) |
| database server, an hour | $0.084 | [Amazon](https://aws.amazon.com/rds/postgresql/pricing/) |
| 1 GB of database storage, a month | $0.131 | [Amazon](https://aws.amazon.com/rds/postgresql/pricing/) |
| load balancer, an hour | $0.0239 | [Amazon](https://aws.amazon.com/elasticloadbalancing/pricing/) |
| one unit of its use, an hour | $0.008 | [Amazon](https://aws.amazon.com/elasticloadbalancing/pricing/) |
| one public address, an hour | $0.005 | [Amazon](https://aws.amazon.com/vpc/pricing/) |
| NAT gateway, an hour | $0.056 | [Amazon](https://aws.amazon.com/vpc/pricing/) |
| 1 GB through the NAT gateway | $0.056 | [Amazon](https://aws.amazon.com/vpc/pricing/) |
| 1 GB of files, a month (S3) | $0.025 | [Amazon](https://aws.amazon.com/s3/pricing/) |
| 1 GB of app images, a month (ECR) | $0.1 | [Amazon](https://aws.amazon.com/ecr/pricing/) |
| 1 GB of new logs (CloudWatch) | $0.67 | [Amazon](https://aws.amazon.com/cloudwatch/pricing/) |
| one alarm, a month | $0.1 | [Amazon](https://aws.amazon.com/cloudwatch/pricing/) |
| one own figure, a month | $0.3 | [Amazon](https://aws.amazon.com/cloudwatch/pricing/) |
| the database's own password in Secrets Manager, a month | $0.4 | [Amazon](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSSecretsManager/current/ap-south-1/index.csv) |
| the key of the secrets, a month | $1 | [Amazon](https://aws.amazon.com/kms/pricing/) |
| names inside the network, a month (Route 53) | $0.5 | [Amazon](https://aws.amazon.com/route53/pricing/) |
| 1 GB sent to the internet from Mumbai | $0.1093 | [Amazon](https://aws.amazon.com/ec2/pricing/on-demand/) |
| flood limit for one front, a month, from 1 February 2027 | $7.3 | [Amazon](https://aws.amazon.com/waf/pricing/) |
| one million requests past the flood limit | $0.6 | [Amazon](https://aws.amazon.com/waf/pricing/) |

