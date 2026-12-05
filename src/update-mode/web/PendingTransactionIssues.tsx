// Purchase alert emails that could not become pending transactions.
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Stack,
  Typography,
} from "@mui/material";
import { useId } from "react";

const names = {
  bmo: "BMO",
  "eq-bank": "EQ Bank",
  "rogers-bank": "Rogers Bank",
  unknown: "Purchase email",
} as const;
type PendingTransactionIssue = { bank: keyof typeof names };
export interface PendingTransactionStatus {
  issues: readonly PendingTransactionIssue[];
}

function Explanation() {
  return (
    <>
      <Typography component="p" variant="h5">
        Couldn’t read this purchase email
      </Typography>
      <Alert severity="error" role="note">
        We couldn’t find the purchase details. The original email is still in
        your purchase mailbox.
      </Alert>
    </>
  );
}

export function PendingTransactionIssues({
  status,
}: {
  status?: PendingTransactionStatus;
}) {
  const id = useId();
  if (!status?.issues.length) return null;
  return (
    <Stack component="section" aria-labelledby={id} spacing={1.5}>
      <Typography id={id} component="h2" variant="h5">
        Purchase mail
      </Typography>
      <div>
        {status.issues.map(({ bank }, index) => {
          // Two emails from the same bank can both fail, so the bank alone isn't unique.
          const panel = id + "-" + index;
          return (
            <Accordion key={panel}>
              <AccordionSummary
                id={panel + "-summary"}
                aria-controls={panel}
                expandIcon={<ExpandMoreIcon />}
              >
                <Stack component="span">
                  <Typography component="span">{names[bank]}</Typography>
                  <Typography
                    component="span"
                    variant="body2"
                    color="text.secondary"
                  >
                    Failed
                  </Typography>
                </Stack>
              </AccordionSummary>
              <AccordionDetails>
                <Stack spacing={1.5}>
                  <Explanation />
                </Stack>
              </AccordionDetails>
            </Accordion>
          );
        })}
      </div>
    </Stack>
  );
}
