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
type PurchaseIssue = { bank: keyof typeof names };
export interface PurchaseInspection {
  issues: readonly PurchaseIssue[];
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

export function PurchaseStatus({ status }: { status?: PurchaseInspection }) {
  const id = useId();
  if (!status?.issues.length) return null;
  return (
    <Stack component="section" aria-labelledby={id} spacing={1.5}>
      <Typography id={id} component="h2" variant="h5">
        Purchase mail
      </Typography>
      <div>
        {status.issues.map(({ bank }) => {
          const panel = id + "-" + bank;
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
